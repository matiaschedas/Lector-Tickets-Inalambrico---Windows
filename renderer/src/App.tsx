import { useEffect, useState } from 'react';
import './App.css';
import { QRCodeSVG } from 'qrcode.react';
import appIcon from './assets/app-icon.png';

interface UpdateInfo {
  success: boolean;
  updateAvailable?: boolean;
  currentVersion?: string;
  latestVersion?: string;
  releaseNotes?: string;
  downloadUrl?: string | null;
  htmlUrl?: string;
  error?: string;
}

function App() {
  const [ip, setIp] = useState<string>('');
  const [dir, setDir] = useState<string>('C:\\Tickets');
  const [geminiApiKey, setGeminiApiKey] = useState<string>('');
  const [geminiModel, setGeminiModel] = useState<string>('gemini-1.5-flash');
  const [stopOnError, setStopOnError] = useState<boolean>(false);
  const [receivedCount, setReceivedCount] = useState<number>(0);
  const [processing, setProcessing] = useState<boolean>(false);
  const [logs, setLogs] = useState<{message: string, type: 'info' | 'error' | 'warning'}[]>([]);
  const [models, setModels] = useState<{name: string, value: string}[]>([]);
  const [statusText, setStatusText] = useState<string>('');
  const [aiPercent, setAiPercent] = useState<number>(0);
  const [progress, setProgress] = useState<{current: number, total: number, fileName: string}>({current: 0, total: 0, fileName: ''});
  const [pausedAtFile, setPausedAtFile] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>('1.0.5');

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState<boolean>(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState<boolean>(false);
  const [downloadProgress, setDownloadProgress] = useState<number>(0);
  const [showUpdateModal, setShowUpdateModal] = useState<boolean>(false);

  const electron = (window as any).require('electron');
  const ipcRenderer = electron.ipcRenderer;

  useEffect(() => {
    ipcRenderer.invoke('get-ip').then((localIp: string) => {
      if (localIp) setIp(localIp);
    });

    ipcRenderer.invoke('get-app-version').then((version: string) => {
      if (version) setAppVersion(version);
    });

    ipcRenderer.invoke('get-config').then((config: any) => {
      if (config.uploadDir) setDir(config.uploadDir);
      if (config.geminiApiKey) setGeminiApiKey(config.geminiApiKey);
      if (config.geminiModel) setGeminiModel(config.geminiModel);
      if (config.stopOnError !== undefined) setStopOnError(config.stopOnError);
    });

    ipcRenderer.invoke('get-models').then((models: any) => {
      setModels(models);
    });

    ipcRenderer.invoke('get-counter').then((count: number) => {
      if (typeof count === 'number') setReceivedCount(count);
    });

    ipcRenderer.on('set-ip', (_event: any, localIp: string) => {
      setIp(localIp);
    });
    
    ipcRenderer.on('ticket-received', (_event: any, count: number) => {
      setReceivedCount(count);
    });

    ipcRenderer.on('processing-progress', (_event: any, data: any) => {
      setProgress(data);
      if (data.total > 0) {
        setAiPercent(Math.round((data.current / data.total) * 100));
      }
    });

    ipcRenderer.on('log-message', (_event: any, data: {message: string, type: 'info' | 'error' | 'warning'}) => {
      setLogs(prev => [...prev, data]);
    });

    ipcRenderer.on('ai-status', (_event: any, text: string) => {
      setStatusText(text);
    });

    ipcRenderer.on('ai-progress', (_event: any, percent: number) => {
      setAiPercent(percent);
    });

    ipcRenderer.on('trigger-check-update', () => {
      checkForUpdates(true);
    });

    ipcRenderer.on('update-download-progress', (_event: any, data: { percent: number }) => {
      setDownloadProgress(data.percent);
    });

    const checkTimer = setTimeout(() => {
      checkForUpdates(false);
    }, 3000);
    
    return () => {
      clearTimeout(checkTimer);
      ipcRenderer.removeAllListeners('set-ip');
      ipcRenderer.removeAllListeners('ticket-received');
      ipcRenderer.removeAllListeners('processing-progress');
      ipcRenderer.removeAllListeners('log-message');
      ipcRenderer.removeAllListeners('ai-status');
      ipcRenderer.removeAllListeners('ai-progress');
      ipcRenderer.removeAllListeners('trigger-check-update');
      ipcRenderer.removeAllListeners('update-download-progress');
    };
  }, [ipcRenderer]);

  const saveGeminiConfig = async () => {
    await ipcRenderer.invoke('save-config', { geminiApiKey, geminiModel, uploadDir: dir, stopOnError });
    alert('Configuración guardada');
  };

  const changeDir = async () => {
    const newDir = await ipcRenderer.invoke('select-directory');
    if (newDir && newDir !== dir) {
      setPausedAtFile(null);
    }
    setDir(newDir);
  };

  const openDir = () => {
    ipcRenderer.invoke('open-directory');
  };

  const resetCounter = () => {
    ipcRenderer.invoke('reset-counter');
  };

  const decrementCounter = () => {
    ipcRenderer.invoke('decrement-counter');
  };

  const incrementCounter = () => {
    ipcRenderer.invoke('increment-counter');
  };

  const checkForUpdates = async (manual: boolean = false) => {
    setCheckingUpdate(true);
    try {
      const res: UpdateInfo = await ipcRenderer.invoke('check-for-updates');
      setCheckingUpdate(false);
      setUpdateInfo(res);
      if (res.success && res.updateAvailable) {
        setShowUpdateModal(true);
      } else if (manual) {
        if (res.success) {
          alert(`La aplicación está actualizada (v${res.currentVersion || appVersion}).`);
        } else {
          alert(`No se pudieron verificar actualizaciones: ${res.error}`);
        }
      }
    } catch (err: any) {
      setCheckingUpdate(false);
      if (manual) alert(`Error al verificar actualizaciones: ${err.message}`);
    }
  };

  const downloadAndInstallUpdate = async () => {
    if (!updateInfo?.downloadUrl) {
      if (updateInfo?.htmlUrl) {
        ipcRenderer.invoke('open-external-url', updateInfo.htmlUrl);
      }
      return;
    }
    setDownloadingUpdate(true);
    setDownloadProgress(0);
    try {
      const res = await ipcRenderer.invoke('download-and-install-update', updateInfo.downloadUrl);
      if (res && !res.success) {
        alert(`Error en la descarga: ${res.error}`);
        setDownloadingUpdate(false);
      }
    } catch (err: any) {
      alert(`Error al actualizar: ${err.message}`);
      setDownloadingUpdate(false);
    }
  };

  const runTicketDump = async (resume: boolean) => {
    if (!geminiApiKey) {
      alert('Por favor, configura tu API Key de Gemini primero.');
      return;
    }
    
    // Guardar configuración actual antes de procesar
    await ipcRenderer.invoke('save-config', { geminiApiKey, geminiModel, uploadDir: dir, stopOnError });
    
    setProcessing(true);
    if (!resume) {
      setLogs([]);
      setPausedAtFile(null);
    }

    const res = await ipcRenderer.invoke('process-all-tickets', { resume });
    setProcessing(false);

    if (res.quotaExceeded) {
      const stoppedFile = res.stoppedFileName || '';
      setPausedAtFile(stoppedFile || null);
      alert(
        `⚠️ La API se quedó sin tokens (Error 429) al procesar "${stoppedFile}".\n\n` +
        `Cambia la API Key o el modelo y presiona "Continuar volcado" para seguir desde "${stoppedFile}".`
      );
      return;
    }

    if (res.success || (res.stoppedDueError)) {
      setPausedAtFile(null);
      let message = res.stoppedDueError 
        ? `⚠️ Procesamiento detenido por error en el archivo: ${res.stoppedFileName}` 
        : '¡Procesamiento finalizado y guardado en Excel!';
      
      if (res.failedFiles && res.failedFiles.length > 0) {
        message += `\n\n⚠️ Los siguientes archivos fallaron:\n${res.failedFiles.join('\n')}`;
      }
      alert(message);
    } else {
      alert('Error en el procesamiento: ' + res.error);
    }
  };

  const processTickets = () => runTicketDump(false);
  const resumeTickets = () => runTicketDump(true);

  return (
    <div className="App">
      <h1 className="app-title">
        <img src={appIcon} alt="Icono Escáner de Tickets" className="app-title-icon" />
        <span>Escáner Inalámbrico de Tickets</span>
      </h1>
      {ip ? (
        <div className="main-container">
          {/* Panel Izquierdo */}
          <div className="left-panel">
            <div className="card">
              <h3>Configuración Gemini</h3>
              <div style={{display: 'flex', flexDirection: 'column', gap: '5px'}}>
                <input 
                  type="password" 
                  value={geminiApiKey} 
                  onChange={(e) => setGeminiApiKey(e.target.value)} 
                  placeholder="API Key"
                />
                <select 
                  value={geminiModel} 
                  onChange={(e) => setGeminiModel(e.target.value)}
                  style={{padding: '6px', borderRadius: '4px'}}
                >
                  {models.map(m => (
                    <option key={m.value} value={m.value}>{m.name}</option>
                  ))}
                </select>
                <button onClick={saveGeminiConfig}>Guardar Configuración</button>
              </div>
            </div>

            <div className="card">
              <h3>Carpeta de Destino</h3>
              <p style={{wordBreak: 'break-all', color: '#111111', fontWeight: 'bold'}}><b>{dir}</b></p>
              <div style={{marginTop: '4px'}}>
                <button onClick={changeDir}>Cambiar carpeta</button>
                <button onClick={openDir}>Abrir carpeta</button>
              </div>
            </div>

            <div className="card">
              <h3>Tickets Recibidos</h3>
              <div className="counter-value">{receivedCount}</div>
              <div className="counter-controls">
                <button
                  className="counter-step-btn"
                  onClick={decrementCounter}
                  disabled={receivedCount <= 0}
                  aria-label="Disminuir contador"
                >
                  -
                </button>
                <button onClick={resetCounter}>Reiniciar contador</button>
                <button
                  className="counter-step-btn"
                  onClick={incrementCounter}
                  aria-label="Aumentar contador"
                >
                  +
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Acciones</h3>
              <label style={{fontSize: '12px', display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '8px', cursor: 'pointer'}}>
                <input type="checkbox" checked={stopOnError} onChange={(e) => setStopOnError(e.target.checked)} />
                Detener al primer error
              </label>
              {pausedAtFile && (
                <div className="quota-warning-banner">
                  ⚠️ Sin tokens (Error 429) en <b>{pausedAtFile}</b>. Cambia de API Key o de modelo y presiona <b>Continuar volcado</b>.
                </div>
              )}
              <div className="action-buttons-row">
                <button 
                  onClick={processTickets} 
                  disabled={processing} 
                  className={`action-btn ${processing ? 'disabled' : 'active'}`}
                >
                  {processing ? `Procesando (${progress.current}/${progress.total}) - ${progress.fileName}` : 'Volcar a Excel'}
                </button>
                <button
                  onClick={resumeTickets}
                  disabled={!pausedAtFile || processing}
                  className={`action-btn resume-btn ${!pausedAtFile || processing ? 'disabled' : 'active'}`}
                >
                  Continuar volcado
                </button>
              </div>
              {processing && (
                <div style={{marginTop: '6px'}}>
                  <p style={{fontSize: '11px', marginBottom: '2px', color: '#111111', fontWeight: 'bold'}}>
                    {statusText || `Analizando: ${progress.fileName}`} {aiPercent > 0 ? `(${aiPercent}%)` : ''}
                  </p>
                  <div style={{width: '100%', background: '#e0e0e0', height: '8px', borderRadius: '4px', overflow: 'hidden', border: '1px solid #b0b0b0'}}>
                    <div style={{width: `${Math.max(aiPercent, 5)}%`, background: '#007bff', height: '100%', transition: 'width 0.3s'}}></div>
                  </div>
                </div>
              )}
            </div>

            <div className="card">
              <h3>Registro de Actividad</h3>
              <div className="log-container" style={{
                width: '100%',
                height: '80px',
                minHeight: '60px',
                resize: 'vertical',
                overflowY: 'auto',
                overflowX: 'hidden',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                overflowWrap: 'anywhere',
                background: '#1e1e1e',
                color: '#fff',
                padding: '6px',
                fontSize: '10px',
                borderRadius: '4px',
                border: '1px solid #444',
                fontFamily: 'monospace'
              }}>
                {logs.length === 0 ? (
                  <span style={{color: '#888'}}>Esperando acciones...</span>
                ) : (
                  logs.map((log, i) => (
                    <div key={i} style={{margin: '2px 0', wordBreak: 'break-word', overflowWrap: 'anywhere', color: log.type === 'error' ? '#ff6b6b' : log.type === 'warning' ? '#fcc419' : '#ffffff'}}>
                      {log.message}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Panel Derecho */}
          <div className="right-panel">
            <h3 style={{margin: '0 0 10px 0', fontSize: '14px', color: '#111111', fontWeight: 'bold'}}>Conectar Celular</h3>
            <p style={{fontSize: '12px', textAlign: 'center', marginBottom: '10px', color: '#111111'}}>
              Escanea este código desde la app móvil
            </p>
            <QRCodeSVG value={ip} size={150} />
            <p style={{marginTop: '12px', fontSize: '13px', fontWeight: 'bold', color: '#111111'}}>
              IP Local: {ip}
            </p>
          </div>
        </div>
      ) : (
        <p>Cargando configuración...</p>
      )}
      
      <div className="app-version-footer">
        <button 
          className="version-update-btn" 
          onClick={() => checkForUpdates(true)}
          disabled={checkingUpdate}
        >
          {checkingUpdate ? 'Buscando actualización...' : `v${appVersion} • Buscar actualización`}
        </button>
      </div>

      {showUpdateModal && updateInfo && (
        <div className="modal-overlay">
          <div className="modal-card">
            <div className="modal-header">
              <h2>🚀 Nueva actualización disponible</h2>
              <button className="close-btn" onClick={() => setShowUpdateModal(false)}>&times;</button>
            </div>
            <div className="modal-body">
              <p className="update-version-text">
                Se ha encontrado la versión <strong>v{updateInfo.latestVersion}</strong> (Versión instalada: v{appVersion}).
              </p>
              {updateInfo.releaseNotes && (
                <div className="release-notes-box">
                  <strong>Notas de la versión:</strong>
                  <pre>{updateInfo.releaseNotes}</pre>
                </div>
              )}
              {downloadingUpdate && (
                <div className="download-progress-container">
                  <p className="download-status-text">
                    Descargando e iniciando instalador... <b>{downloadProgress}%</b>
                  </p>
                  <div className="progress-bar-bg">
                    <div className="progress-bar-fill" style={{ width: `${Math.max(downloadProgress, 3)}%` }}></div>
                  </div>
                </div>
              )}
            </div>
            <div className="modal-footer">
              {!downloadingUpdate ? (
                <>
                  {updateInfo.downloadUrl ? (
                    <button className="btn-install" onClick={downloadAndInstallUpdate}>
                      Descargar e Instalar
                    </button>
                  ) : (
                    <button className="btn-install" onClick={() => ipcRenderer.invoke('open-external-url', updateInfo.htmlUrl)}>
                      Ver en GitHub
                    </button>
                  )}
                  {updateInfo.htmlUrl && (
                    <button className="btn-github" onClick={() => ipcRenderer.invoke('open-external-url', updateInfo.htmlUrl)}>
                      Ver Cambios
                    </button>
                  )}
                  <button className="btn-close" onClick={() => setShowUpdateModal(false)}>
                    Cerrar
                  </button>
                </>
              ) : (
                <span className="downloading-notice">Iniciando actualizador, la app se cerrará automáticamente...</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
