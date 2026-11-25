import { useEffect, useState } from 'react';
import './App.css';
import { QRCodeSVG } from 'qrcode.react';

function App() {
  const [ip, setIp] = useState<string>('');
  const [dir, setDir] = useState<string>('C:\\Tickets');
  const [geminiApiKey, setGeminiApiKey] = useState<string>('');
  const [geminiModel, setGeminiModel] = useState<string>('gemini-1.5-flash');
  const [receivedCount, setReceivedCount] = useState<number>(0);
  const [processing, setProcessing] = useState<boolean>(false);
  const [logs, setLogs] = useState<{message: string, type: 'info' | 'error' | 'warning'}[]>([]);
  const [models, setModels] = useState<{name: string, value: string}[]>([]);
  const [statusText, setStatusText] = useState<string>('');
  const [aiPercent, setAiPercent] = useState<number>(0);
  const [progress, setProgress] = useState<{current: number, total: number, fileName: string}>({current: 0, total: 0, fileName: ''});

  const electron = (window as any).require('electron');
  const ipcRenderer = electron.ipcRenderer;

  useEffect(() => {
    ipcRenderer.invoke('get-ip').then((localIp: string) => {
      if (localIp) setIp(localIp);
    });

    ipcRenderer.invoke('get-config').then((config: any) => {
      if (config.uploadDir) setDir(config.uploadDir);
      if (config.geminiApiKey) setGeminiApiKey(config.geminiApiKey);
      if (config.geminiModel) setGeminiModel(config.geminiModel);
    });

    ipcRenderer.invoke('get-models').then((models: any) => {
      setModels(models);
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
    
    return () => {
      ipcRenderer.removeAllListeners('set-ip');
      ipcRenderer.removeAllListeners('ticket-received');
      ipcRenderer.removeAllListeners('processing-progress');
      ipcRenderer.removeAllListeners('log-message');
      ipcRenderer.removeAllListeners('ai-status');
      ipcRenderer.removeAllListeners('ai-progress');
    };
  }, [ipcRenderer]);

  const saveGeminiConfig = async () => {
    await ipcRenderer.invoke('save-config', { geminiApiKey, geminiModel, uploadDir: dir });
    alert('Configuración guardada');
  };

  const changeDir = async () => {
    const newDir = await ipcRenderer.invoke('select-directory');
    setDir(newDir);
  };

  const openDir = () => {
    ipcRenderer.invoke('open-directory');
  };

  const resetCounter = () => {
    ipcRenderer.invoke('reset-counter');
  };

  const processTickets = async () => {
    if (!geminiApiKey) {
      alert('Por favor, configura tu API Key de Gemini primero.');
      return;
    }
    
    // Guardar configuración actual antes de procesar
    await ipcRenderer.invoke('save-config', { geminiApiKey, geminiModel, uploadDir: dir });
    
    setProcessing(true);
    setLogs([]);
    const res = await ipcRenderer.invoke('process-all-tickets');
    setProcessing(false);
    if (res.success) {
      let message = '¡Procesamiento finalizado y guardado en Excel!';
      if (res.failedFiles && res.failedFiles.length > 0) {
        message += `\n\n⚠️ Los siguientes archivos fallaron tras 3 intentos:\n${res.failedFiles.join('\n')}`;
      }
      alert(message);
    } else {
      alert('Error en el procesamiento: ' + res.error);
    }
  };

  return (
    <div className="App">
      <h1 className="app-title">Escáner Inalámbrico de Tickets</h1>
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
              <button onClick={resetCounter}>Reiniciar contador</button>
            </div>

            <div className="card">
              <h3>Acciones</h3>
              <button 
                onClick={processTickets} 
                disabled={processing} 
                className="action-btn active"
              >
                {processing ? `Procesando (${progress.current}/${progress.total}) - ${progress.fileName}` : 'Volcar a Excel'}
              </button>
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
    </div>
  );
}

export default App;
