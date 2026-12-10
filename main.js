const { app, BrowserWindow, ipcMain, dialog, Notification, shell, Menu } = require('electron');
const path = require('path');
const APP_VERSION = require('./package.json').version;
const isDev = require('electron-is-dev');
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const { spawn, execSync } = require('child_process');
const axios = require('axios');
const ExcelJS = require('exceljs');
const https = require('https');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const logPath = path.join(app.getPath('userData'), 'app.log');
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const MODELS_FILE_RESOURCES = path.join(process.resourcesPath, 'models.json');
const MODELS_FILE_DIRNAME = path.join(__dirname, 'models.json');
const MODELS_FILE = fs.existsSync(MODELS_FILE_RESOURCES) ? MODELS_FILE_RESOURCES : MODELS_FILE_DIRNAME;

function getAssetPath(filename) {
    const resPath = path.join(process.resourcesPath, 'assets', filename);
    if (fs.existsSync(resPath)) return resPath;
    return path.join(__dirname, 'assets', filename);
}

function logToFile(message) {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] ${message}\n`;
    fs.appendFileSync(logPath, logMessage);
    console.log(logMessage);
}

logToFile(`Usando archivo de modelos: ${MODELS_FILE}`);

function getDefaultOllamaPath() {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const stdPath = path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe');
    if (fs.existsSync(stdPath)) return stdPath;
    
    // Fallback: intentar detectar si el usuario instaló en otra ruta (ej. otra carpeta de usuario)
    // El log muestra que la ruta guardada es C:\Users\matia\AppData\Local\Programs\Ollama
    // pero el usuario actual parece ser "Agente".
    
    try {
        const whereRes = execSync('where ollama', { encoding: 'utf8' }).trim().split(/[\r\n]+/)[0];
        if (whereRes && fs.existsSync(whereRes)) return whereRes;
    } catch (e) {}

    return stdPath;
}

function loadConfig() {
    if (fs.existsSync(CONFIG_PATH)) {
        try {
            return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        } catch (e) {
            logToFile(`Error al cargar config.json: ${e.message}`);
        }
    }
    return { geminiApiKey: '', geminiModel: 'gemini-1.5-flash', uploadDir: 'C:\\Tickets', stopOnError: false };
}

function saveConfig(config) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

let config = loadConfig();
let uploadDir = config.uploadDir || 'C:\\Tickets';
let pausedDumpState = null;

// --- IA Setup ---

function hasDedicatedGPU() {
    try {
        const stdout = execSync('powershell -Command "Get-CimInstance Win32_VideoController | Select-Object Name, AdapterRAM, PNPDeviceID | ConvertTo-Json"', { encoding: 'utf8', timeout: 5000 });
        if (!stdout || !stdout.trim()) return false;
        
        let controllers = JSON.parse(stdout.trim());
        if (!Array.isArray(controllers)) controllers = [controllers];

        for (const gpu of controllers) {
            const name = (gpu.Name || '').toLowerCase();
            const ram = Number(gpu.AdapterRAM) || 0;
            const dedicatedKeywords = ['nvidia', 'geforce', 'quadro', 'rtx', 'gtx', 'tesla', 'radeon rx', 'radeon pro', 'firepro', 'arc a', 'arc(tm)'];
            const isIntegrated = (name.includes('intel') && !name.includes('arc')) || name.includes('virtualbox') || name.includes('basic display') || name.includes('standard vga') || name.includes('vmware') || name.includes('citrix');
            const hasDedicatedName = dedicatedKeywords.some(kw => name.includes(kw));
            if (hasDedicatedName || (!isIntegrated && ram >= 1073741824)) return true;
        }
        return false;
    } catch (err) {
        console.error('Error al detectar GPU:', err);
        return false;
    }
}

// --- (Se eliminan funciones de Ollama, no necesarias para Gemini) ---

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    let preferredIP = '127.0.0.1';
    
    for (const name of Object.keys(interfaces)) {
        // Ignorar adaptadores virtuales comunes
        if (name.toLowerCase().includes('virtualbox') || name.toLowerCase().includes('vmware') || name.toLowerCase().includes('vbox')) {
            continue;
        }

        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                // Si encontramos una IP que parece de router doméstico, la preferimos
                if (iface.address.startsWith('192.168.0.') || iface.address.startsWith('192.168.1.')) {
                    return iface.address;
                }
                preferredIP = iface.address;
            }
        }
    }
    return preferredIP;
}

const localIp = getLocalIP();
const server = express();
const PORT = 3000;
uploadDir = config.uploadDir || 'C:\\Tickets';

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

// IPC handlers for config
ipcMain.handle('get-config', () => config);

ipcMain.handle('get-models', () => {
    try {
        if (fs.existsSync(MODELS_FILE)) {
            return JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
        }
    } catch (e) {
        logToFile(`Error al cargar models.json: ${e.message}`);
    }
    // Fallback si no existe o falla
    return [{ name: "Gemini 1.5 Flash", value: "gemini-1.5-flash" }];
});

ipcMain.handle('save-config', (event, newConfig) => {
    config = { ...config, ...newConfig };
    if (newConfig.uploadDir) uploadDir = newConfig.uploadDir;
    saveConfig(config);
    return true;
});

async function extractTotalWithGemini(filePath) {
    if (!config.geminiApiKey) {
        throw new Error("API Key de Gemini no configurada.");
    }
    const genAI = new GoogleGenerativeAI(config.geminiApiKey);
    const modelName = config.geminiModel || "gemini-1.5-flash";
    const model = genAI.getGenerativeModel({ model: modelName });

    const imageBuffer = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';
    const imagePart = {
        inlineData: {
            data: imageBuffer.toString("base64"),
            mimeType: mimeType,
        },
    };

    const prompt = `Analiza esta imagen de un ticket. Extrae el importe total. Responde solo con el número del total usando siempre el punto (.) como separador de decimales y sin separador de miles (ejemplo: 36070.37). No incluyas el símbolo $, ni espacios, ni letras. Si no encuentras el total, responde '0.00'`;

    // Timeout logic: 60 seconds
    const TIMEOUT_MS = 60000;
    const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Timeout: Gemini API tardó más de 1 minuto")), TIMEOUT_MS)
    );

    const generationPromise = model.generateContent([prompt, imagePart]);

    const result = await Promise.race([generationPromise, timeoutPromise]);
    const response = await result.response;
    const text = response.text();
    logToFile(`Respuesta de Gemini: ${text}`);

    // Limpieza del resultado: remueve el símbolo $, espacios y ajusta separadores
    let cleaned = text.replace(/[\$\s]/g, '').trim();
    if (cleaned.includes(',') && !cleaned.includes('.')) {
        cleaned = cleaned.replace(',', '.');
    } else if (cleaned.includes(',') && cleaned.includes('.')) {
        cleaned = cleaned.replace(/,/g, '');
    }

    return cleaned;
}

function isStatus429Error(error) {
    if (!error) return false;
    if (error.status === 429 || error.statusCode === 429) return true;
    if (error.response && error.response.status === 429) return true;
    const msg = String(error.message || '');
    return /\[429\b|status\s*:?\s*429\b|\b429\s+Too Many Requests\b/i.test(msg);
}

function sortTicketFiles(a, b) {
    const baseA = path.basename(a, path.extname(a));
    const baseB = path.basename(b, path.extname(b));
    const cmp = baseA.localeCompare(baseB, undefined, { numeric: true, sensitivity: 'base' });
    if (cmp !== 0) return cmp;
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

ipcMain.handle('process-all-tickets', async (event, options = {}) => {
    try {
        if (!config.geminiApiKey) return { success: false, error: 'API Key de Gemini no configurada.' };

        const isResume = Boolean(options && options.resume);
        const files = fs.readdirSync(uploadDir)
            .filter(f => f.toLowerCase().endsWith('.jpg') || f.toLowerCase().endsWith('.png'))
            .sort(sortTicketFiles);

        let startIndex = 0;
        if (isResume) {
            if (!pausedDumpState || pausedDumpState.uploadDir !== uploadDir) {
                return { success: false, error: 'No hay un volcado pausado para continuar en esta carpeta.' };
            }
            const idx = files.findIndex(f => sortTicketFiles(f, pausedDumpState.resumeFile) >= 0);
            if (idx === -1) {
                pausedDumpState = null;
                return { success: true, failedFiles: [] };
            }
            startIndex = idx;
            event.sender.send('ai-status', `Reanudando volcado desde ${files[startIndex]}...`);
            event.sender.send('log-message', {
                message: `▶️ Reanudando volcado desde ${files[startIndex]}...`,
                type: 'info'
            });
        } else {
            pausedDumpState = null;
            event.sender.send('ai-status', 'Procesando tickets con Gemini...');
        }

        const excelPath = path.join(uploadDir, 'Resultados.xlsx');
        
        const workbook = new ExcelJS.Workbook();
        let worksheet;
        let targetRow = 2; // Empezamos después de los encabezados

        if (fs.existsSync(excelPath)) {
            // Aseguramos que el archivo no esté bloqueado antes de leer/procesar
            try {
                const fd = fs.openSync(excelPath, 'r+');
                fs.closeSync(fd);
            } catch (e) {
                throw new Error("No se pudo acceder a Resultados.xlsx. Asegúrate de que el archivo esté cerrado en Excel.");
            }

            await workbook.xlsx.readFile(excelPath);
            worksheet = workbook.getWorksheet('Resultados') || workbook.worksheets[0];

            if (!worksheet) {
                worksheet = workbook.addWorksheet('Resultados');
                worksheet.columns = [
                    { header: 'Importe Total', key: 'total', width: 20 },
                    { header: 'Archivo', key: 'archivo', width: 30 }
                ];
                targetRow = 2;
            } else {
                let lastUsedRow = 0;
                const hasValue = (v) => v !== null && v !== undefined && v !== '';
                worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
                    const aVal = row.getCell(1).value;
                    const bVal = row.getCell(2).value;
                    if (hasValue(aVal) || hasValue(bVal) || row.actualCellCount > 0) {
                        if (rowNumber > lastUsedRow) {
                            lastUsedRow = rowNumber;
                        }
                    }
                });

                if (lastUsedRow === 0) {
                    worksheet.columns = [
                        { header: 'Importe Total', key: 'total', width: 20 },
                        { header: 'Archivo', key: 'archivo', width: 30 }
                    ];
                    targetRow = 2;
                } else {
                    targetRow = lastUsedRow + 1;
                }
            }
        } else {
            worksheet = workbook.addWorksheet('Resultados');
            worksheet.columns = [
                { header: 'Importe Total', key: 'total', width: 20 },
                { header: 'Archivo', key: 'archivo', width: 30 }
            ];
            targetRow = 2;
        }

        const failedFiles = [];
        let stoppedDueError = false;
        let quotaExceeded = false;
        let stoppedFileName = '';

        for (let i = startIndex; i < files.length; i++) {
            const filePath = path.join(uploadDir, files[i]);
            
            let total = null;
            let retries = 0;
            const maxRetries = 3;
            let fileFailed = false;

            while (retries < maxRetries && total === null) {
                const statusName = retries === 0 
                    ? files[i] 
                    : `${files[i]} (Reintento ${retries}/${maxRetries})`;
                
                if (retries > 0) {
                    event.sender.send('log-message', { message: `⚠️ Fallo en ${files[i]}, reintento ${retries}/${maxRetries}`, type: 'warning' });
                }
                
                console.log(`Progreso: Procesando ${i + 1}/${files.length} - ${statusName}`);
                event.sender.send('processing-progress', { 
                    current: i + 1, 
                    total: files.length,
                    fileName: statusName 
                });

                try {
                    const result = await extractTotalWithGemini(filePath);
                    const parsed = parseFloat(result);
                    if (!isNaN(parsed) && parsed > 0) {
                        total = parsed;
                    } else {
                        throw new Error(`Resultado no válido ("${result}")`);
                    }
                } catch (error) {
                    if (isStatus429Error(error)) {
                        quotaExceeded = true;
                        stoppedFileName = files[i];
                        pausedDumpState = { uploadDir, resumeFile: files[i] };
                        const quotaMsg = `🛑 Error 429: La API se quedó sin tokens/cuota en ${files[i]}. Cambia la API Key o el modelo y presiona "Continuar volcado".`;
                        event.sender.send('log-message', { message: quotaMsg, type: 'error' });
                        logToFile(`Error 429 en ${files[i]}: ${error.message}`);
                        break;
                    }

                    retries++;
                    event.sender.send('log-message', { message: `❌ Error en ${files[i]}: ${error.message}`, type: 'error' });
                    logToFile(`Intento ${retries}/${maxRetries} fallido para ${files[i]}: ${error.message}`);
                    if (retries >= maxRetries) {
                        failedFiles.push(files[i]);
                        fileFailed = true;
                    } else {
                        await new Promise(r => setTimeout(r, 1000));
                    }
                }
            }

            if (quotaExceeded) {
                break;
            }

            if (total !== null) {
                worksheet.getCell(`A${targetRow}`).value = total;
                worksheet.getCell(`B${targetRow}`).value = files[i];
                targetRow++;
            } else if (fileFailed && config.stopOnError) {
                stoppedDueError = true;
                stoppedFileName = files[i];
                event.sender.send('log-message', { message: `🛑 Deteniendo volcado por error en archivo: ${files[i]}`, type: 'error' });
                break;
            }
        }

        await workbook.xlsx.writeFile(excelPath);
        // Pequeña pausa para asegurar liberación de IO
        await new Promise(r => setTimeout(r, 500));

        if (!quotaExceeded) {
            pausedDumpState = null;
        }
        
        return { success: !stoppedDueError && !quotaExceeded, stoppedDueError, quotaExceeded, stoppedFileName, failedFiles };

    } catch (error) {
        logToFile(`Error fatal en process-all-tickets: ${error.message}`);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('select-directory', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (!result.canceled) {
        uploadDir = result.filePaths[0];
        return uploadDir;
    }
    return uploadDir;
});

// IPC para obtener IP y versión
ipcMain.handle('get-ip', () => localIp);
ipcMain.handle('get-app-version', () => APP_VERSION);

function compareVersions(v1, v2) {
    const clean = v => (v || '').toString().replace(/^v/i, '').trim();
    const p1 = clean(v1).split('.').map(n => parseInt(n, 10) || 0);
    const p2 = clean(v2).split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(p1.length, p2.length);
    for (let i = 0; i < len; i++) {
        const num1 = p1[i] || 0;
        const num2 = p2[i] || 0;
        if (num1 < num2) return -1;
        if (num1 > num2) return 1;
    }
    return 0;
}

async function checkForUpdates() {
    const repoUrl = 'https://api.github.com/repos/matiaschedas/Lector-Tickets-Inalambrico---Windows/releases/latest';
    try {
        const response = await axios.get(repoUrl, {
            headers: {
                'User-Agent': 'LecturaTicketsWin-App',
                'Accept': 'application/vnd.github.v3+json'
            },
            timeout: 10000
        });

        const release = response.data;
        const latestTag = release.tag_name || '';
        const isNewer = compareVersions(APP_VERSION, latestTag) < 0;

        let exeAsset = null;
        if (release.assets && Array.isArray(release.assets)) {
            exeAsset = release.assets.find(a => a.name && a.name.toLowerCase().endsWith('.exe'));
        }

        return {
            success: true,
            updateAvailable: isNewer,
            currentVersion: APP_VERSION,
            latestVersion: latestTag.replace(/^v/i, ''),
            releaseNotes: release.body || '',
            downloadUrl: exeAsset ? exeAsset.browser_download_url : null,
            htmlUrl: release.html_url || 'https://github.com/matiaschedas/Lector-Tickets-Inalambrico---Windows/releases'
        };
    } catch (error) {
        logToFile(`Error buscando actualizaciones: ${error.message}`);
        return {
            success: false,
            error: error.response && error.response.status === 404 
                ? 'No se encontraron lanzamientos en GitHub.' 
                : error.message
        };
    }
}

ipcMain.handle('check-for-updates', async () => {
    return await checkForUpdates();
});

ipcMain.handle('download-and-install-update', async (event, downloadUrl) => {
    try {
        if (!downloadUrl) throw new Error('No hay URL de descarga del archivo .exe.');

        const tempDir = app.getPath('temp');
        const filePath = path.join(tempDir, 'LecturaTickets-Update-Installer.exe');

        logToFile(`Iniciando descarga de actualización desde: ${downloadUrl}`);
        
        const response = await axios({
            method: 'get',
            url: downloadUrl,
            responseType: 'stream',
            headers: {
                'User-Agent': 'LecturaTicketsWin-App'
            }
        });

        const totalLength = parseInt(response.headers['content-length'], 10) || 0;
        let downloadedLength = 0;

        const writer = fs.createWriteStream(filePath);

        response.data.on('data', (chunk) => {
            downloadedLength += chunk.length;
            if (totalLength > 0) {
                const percent = Math.round((downloadedLength / totalLength) * 100);
                event.sender.send('update-download-progress', { percent, downloadedLength, totalLength });
            }
        });

        response.data.pipe(writer);

        return new Promise((resolve, reject) => {
            writer.on('finish', () => {
                logToFile(`Descarga completada en: ${filePath}`);
                setTimeout(() => {
                    const installer = spawn(filePath, [], {
                        detached: true,
                        stdio: 'ignore'
                    });
                    installer.unref();
                    app.quit();
                }, 1000);
                resolve({ success: true });
            });
            writer.on('error', (err) => {
                logToFile(`Error al guardar instalador: ${err.message}`);
                reject({ success: false, error: err.message });
            });
        });
    } catch (err) {
        logToFile(`Error en descarga de actualización: ${err.message}`);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('open-external-url', (event, url) => {
    if (url) shell.openExternal(url);
});

ipcMain.handle('open-directory', () => {
    shell.openPath(uploadDir);
});

ipcMain.handle('get-counter', () => receivedCount);

ipcMain.handle('reset-counter', () => {
    receivedCount = 0;
    if (mainWindow) {
        mainWindow.webContents.send('ticket-received', receivedCount);
    }
});

ipcMain.handle('decrement-counter', () => {
    receivedCount = Math.max(0, receivedCount - 1);
    if (mainWindow) {
        mainWindow.webContents.send('ticket-received', receivedCount);
    }
    return receivedCount;
});

ipcMain.handle('increment-counter', () => {
    receivedCount++;
    if (mainWindow) {
        mainWindow.webContents.send('ticket-received', receivedCount);
    }
    return receivedCount;
});

server.use(cors());
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

function getUniqueFilePath(dir, baseName, ext) {
    let candidate = path.join(dir, `${baseName}${ext}`);
    if (!fs.existsSync(candidate)) {
        return candidate;
    }
    let suffix = 2;
    while (true) {
        candidate = path.join(dir, `${baseName}-${suffix}${ext}`);
        if (!fs.existsSync(candidate)) {
            return candidate;
        }
        suffix++;
    }
}

server.post('/upload', upload.single('ticket'), (req, res) => {
    if (!req.file) {
        return res.status(400).send({ error: 'No ticket file received' });
    }
    receivedCount++;
    const oldPath = req.file.path;
    const newPath = getUniqueFilePath(uploadDir, `${receivedCount}`, '.jpg');
    fs.renameSync(oldPath, newPath);
    
    if (mainWindow) {
        mainWindow.webContents.send('ticket-received', receivedCount);
    }
    // Notificación nativa de Windows desactivada
    // new Notification({
    //     title: 'Ticket Recibido',
    //     body: `Total recibidos: ${receivedCount}\nGuardado en: ${uploadDir}`
    // }).show();
    res.status(200).send({ message: 'Ticket received!' });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
});
// --------------------

let mainWindow;
let receivedCount = 0;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 900,
        height: 720,
        icon: getAssetPath('icon.ico'),
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
        },
    });

    mainWindow.loadFile(path.join(__dirname, 'renderer/dist/index.html'));
    
    mainWindow.webContents.on('did-finish-load', () => {
        mainWindow.webContents.send('set-ip', localIp);
    });
}

function createMenu() {
    const currentVersion = require('./package.json').version;
    const template = [
        {
            label: 'Archivo',
            submenu: [
                { label: 'Salir', role: 'quit' }
            ]
        },
        {
            label: 'Editar',
            submenu: [
                { label: 'Deshacer', role: 'undo' },
                { label: 'Rehacer', role: 'redo' },
                { type: 'separator' },
                { label: 'Cortar', role: 'cut' },
                { label: 'Copiar', role: 'copy' },
                { label: 'Pegar', role: 'paste' },
                { label: 'Seleccionar todo', role: 'selectAll' }
            ]
        },
        {
            label: 'Ver',
            submenu: [
                { label: 'Recargar', role: 'reload' },
                { label: 'Forzar recarga', role: 'forceReload' },
                { label: 'Herramientas de desarrollo', role: 'toggleDevTools' },
                { type: 'separator' },
                { label: 'Tamaño real', role: 'resetZoom' },
                { label: 'Acercar', role: 'zoomIn' },
                { label: 'Alejar', role: 'zoomOut' },
                { type: 'separator' },
                { label: 'Pantalla completa', role: 'togglefullscreen' }
            ]
        },
        {
            label: 'Ventana',
            submenu: [
                { label: 'Minimizar', role: 'minimize' },
                { label: 'Cerrar', role: 'close' }
            ]
        },
        {
            label: 'Ayuda',
            submenu: [
                {
                    label: `Versión v${currentVersion}`,
                    enabled: false
                },
                {
                    label: 'Buscar actualizaciones...',
                    click: () => {
                        if (mainWindow) {
                            mainWindow.webContents.send('trigger-check-update');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Acerca de...',
                    click: () => {
                        dialog.showMessageBox(mainWindow, {
                            type: 'info',
                            title: 'Acerca de Escáner Inalámbrico de Tickets',
                            message: 'Escáner Inalámbrico de Tickets',
                            detail: `Versión: v${currentVersion}`,
                            icon: getAssetPath('icon.png')
                        });
                    }
                }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}

app.whenReady().then(() => {
    createMenu();
    createWindow();
});

// ---
