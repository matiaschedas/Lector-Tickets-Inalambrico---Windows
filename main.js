const { app, BrowserWindow, ipcMain, dialog, Notification, shell } = require('electron');
const path = require('path');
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
    return { geminiApiKey: '', geminiModel: 'gemini-1.5-flash', uploadDir: 'C:\\Tickets' };
}

function saveConfig(config) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

let config = loadConfig();
let uploadDir = config.uploadDir || 'C:\\Tickets';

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
    const imagePart = {
        inlineData: {
            data: imageBuffer.toString("base64"),
            mimeType: "image/jpeg",
        },
    };

    const prompt = `Analiza esta imagen de un ticket. Extrae el importe total. Responde solo con el número del total (ejemplo: 36070.37). Si no encuentras el total, responde '0.00'`;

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
    return text.trim();
}

ipcMain.handle('process-all-tickets', async (event) => {
    try {
        if (!config.geminiApiKey) return { success: false, error: 'API Key de Gemini no configurada.' };
        
        event.sender.send('ai-status', 'Procesando tickets con Gemini...');

        const files = fs.readdirSync(uploadDir).filter(f => f.endsWith('.jpg') || f.endsWith('.png'));
        const excelPath = path.join(uploadDir, 'Resultados.xlsx');
        
        // Creamos el workbook desde cero para evitar corrupciones de lectura de plantilla
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Resultados');
        
        // Definir encabezados (si esto coincide con tu plantilla)
        worksheet.columns = [
            { header: 'Importe Total', key: 'total', width: 20 },
            { header: 'Archivo', key: 'archivo', width: 30 }
        ];
        
        // Aseguramos que el archivo no esté bloqueado antes de escribir
        try {
            if (fs.existsSync(excelPath)) {
                fs.unlinkSync(excelPath);
            }
        } catch (e) {
            throw new Error("No se pudo sobrescribir Resultados.xlsx. Asegúrate de que el archivo esté cerrado en Excel.");
        }

        const failedFiles = [];
        let targetRow = 2; // Empezamos después de los encabezados

        for (let i = 0; i < files.length; i++) {
            const filePath = path.join(uploadDir, files[i]);
            
            let total = null;
            let retries = 0;
            const maxRetries = 3;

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
                    retries++;
                    event.sender.send('log-message', { message: `❌ Error en ${files[i]}: ${error.message}`, type: 'error' });
                    logToFile(`Intento ${retries}/${maxRetries} fallido para ${files[i]}: ${error.message}`);
                    if (retries >= maxRetries) {
                        failedFiles.push(files[i]);
                    } else {
                        await new Promise(r => setTimeout(r, 1000));
                    }
                }
            }

            if (total !== null) {
                worksheet.getCell(`A${targetRow}`).value = total;
                worksheet.getCell(`B${targetRow}`).value = files[i];
                targetRow++;
            }
        }

        await workbook.xlsx.writeFile(excelPath);
        // Pequeña pausa para asegurar liberación de IO
        await new Promise(r => setTimeout(r, 500));
        
        return { success: true, failedFiles };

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

// IPC para obtener IP
ipcMain.handle('get-ip', () => localIp);

ipcMain.handle('open-directory', () => {
    shell.openPath(uploadDir);
});

ipcMain.handle('reset-counter', () => {
    receivedCount = 0;
    if (mainWindow) {
        mainWindow.webContents.send('ticket-received', receivedCount);
    }
});

server.use(cors());
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

server.post('/upload', upload.single('ticket'), (req, res) => {
    receivedCount++;
    const oldPath = req.file.path;
    const newPath = path.join(uploadDir, `${receivedCount}.jpg`);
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

app.whenReady().then(createWindow);

// ---
