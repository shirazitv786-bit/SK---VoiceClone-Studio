require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { prisma, checkDatabaseConnection } = require('./prismaClient');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const userRoutes = require('./routes/user');
const { bootstrapSuperadmin } = require('./bootstrapSuperadmin');
const { optionalAuth, authenticateToken, requireAdmin, requireSuperadmin } = require('./middleware/auth');
const { initScheduledCleanup, cleanupOldAudioFiles } = require('./utils/storageCleanup');
const { sweepExpiredSubscriptions, checkAndExpireUser } = require('./utils/subscriptionManager');

const app = express();
const PORT = process.env.PORT || 5000;

// Security: Enable reverse proxy support for Railway / Cloudflare / Nginx (resolves true client IP)
app.set('trust proxy', 1);

// Security: Disable X-Powered-By to prevent technology stack disclosure
app.disable('x-powered-by');

// 1. HTTP Security Headers with Helmet
app.use(helmet({
  contentSecurityPolicy: false, // Allows CDN scripts, Google Fonts, and audio player blobs
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// 2. CORS Security Configuration
app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// 3. Body Parser with bounded limits (prevents payload exhaustion)
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// 4. Rate Limiting Protection (DDoS and brute-force mitigations)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: { success: false, error: 'Rate limit exceeded. Please try again later.' }
});
app.use('/api', apiLimiter);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100, // 100 attempts per 15 minutes per unique client IP
  skipSuccessfulRequests: true, // Legitimate logins do not consume limit
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: { success: false, error: 'Too many authentication attempts from this IP. Please wait a few minutes and try again.' }
});
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

const ttsLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Synthesis rate limit reached. Please wait a moment.' }
});

// 5. Mount Authentication, User & Admin Management Routes
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin', adminRoutes);

// 6. Public Subscription Packages & Pricing Plans Endpoint
const { DEFAULT_PLANS } = require('./utils/defaultPlans');
app.get('/api/plans', async (req, res) => {
  try {
    const plansSetting = await prisma.systemSetting.findUnique({
      where: { key: 'plans_config' }
    });
    if (plansSetting && plansSetting.value) {
      try {
        const parsed = JSON.parse(plansSetting.value);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return res.json({ success: true, plans: parsed });
        }
      } catch (e) {}
    }
    return res.json({ success: true, plans: DEFAULT_PLANS });
  } catch (err) {
    return res.json({ success: true, plans: DEFAULT_PLANS });
  }
});

/**
 * Resolves maximum characters allowed per generation dynamically from active plans configuration
 */
async function getDynamicPlanMaxChars(planName) {
  try {
    const plansSetting = await prisma.systemSetting.findUnique({
      where: { key: 'plans_config' }
    });
    let activePlans = DEFAULT_PLANS;
    if (plansSetting && plansSetting.value) {
      try {
        const parsed = JSON.parse(plansSetting.value);
        if (Array.isArray(parsed) && parsed.length > 0) {
          activePlans = parsed;
        }
      } catch (e) {}
    }
    const cleanPlan = (planName || 'Free').trim().toLowerCase();
    const matched = activePlans.find(p => 
      (p.id && p.id.trim().toLowerCase() === cleanPlan) || 
      (p.name && p.name.trim().toLowerCase() === cleanPlan)
    );
    if (matched && matched.maxCharsPerGen) {
      return parseInt(matched.maxCharsPerGen, 10);
    }
  } catch (e) {
    console.warn('[Plan Check Error]:', e.message);
  }
  return (planName && planName.toLowerCase() !== 'free') ? 15000 : 2500;
}

/**
 * One-time migration (2026-12-06): Studio plan character limit 7,000 -> 50,000.
 * The live limit is read from the DB `plans_config` row when one exists, so
 * changing the code defaults alone would not change the live limit. If the
 * saved Studio plan still has the old default (exactly 7000), raise it to
 * 50000 (and update its feature text). Runs on every boot but only ever
 * changes the old-default value, so an admin-set value is never touched.
 */
async function migrateStudioCharLimit() {
  try {
    const plansSetting = await prisma.systemSetting.findUnique({
      where: { key: 'plans_config' }
    });
    if (!plansSetting || !plansSetting.value) return;
    const parsed = JSON.parse(plansSetting.value);
    if (!Array.isArray(parsed)) return;
    const studio = parsed.find(p =>
      (p.id && String(p.id).trim().toLowerCase() === 'studio') ||
      (p.name && String(p.name).trim().toLowerCase() === 'studio')
    );
    if (!studio || parseInt(studio.maxCharsPerGen, 10) !== 7000) return;
    studio.maxCharsPerGen = 50000;
    if (Array.isArray(studio.features)) {
      studio.features = studio.features.map(f =>
        String(f).replace('Maximum 7,000 characters per regular generation', 'Maximum 50,000 characters per regular generation')
      );
    }
    await prisma.systemSetting.update({
      where: { key: 'plans_config' },
      data: { value: JSON.stringify(parsed) }
    });
    console.log('[Plans Migration] Studio plan limit raised 7,000 -> 50,000 chars.');
  } catch (e) {
    console.warn('[Plans Migration Error]:', e.message);
  }
}

// Ensure required application directories and data files exist
const voicesDir = path.join(__dirname, 'voices');
const audioDir = path.join(__dirname, 'audio');
const tempDir = path.join(__dirname, 'temp');
const paymentsDir = path.join(__dirname, 'uploads', 'payments');
const historyFile = path.join(__dirname, 'history.json');
const registryFile = path.join(__dirname, 'voices_registry.json');

if (!fs.existsSync(voicesDir)) fs.mkdirSync(voicesDir, { recursive: true });
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
if (!fs.existsSync(paymentsDir)) fs.mkdirSync(paymentsDir, { recursive: true });
if (!fs.existsSync(historyFile)) fs.writeFileSync(historyFile, JSON.stringify([], null, 2));

const frontendDist = path.join(__dirname, 'frontend', 'dist');

// Serve static assets from frontend build, dedicated audio and voices directories
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
}
// Serve static audio and voices with explicit cross-origin headers and range requests
const staticAudioOptions = {
  setHeaders: (res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Accept-Ranges', 'bytes');
  }
};

app.use('/voices', (req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}, express.static(voicesDir, staticAudioOptions));

app.use('/audio', (req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}, express.static(audioDir, staticAudioOptions));

// If audio file is missing or was cleaned up after 24h, return informative 410 Gone
app.use('/audio/:filename', (req, res) => {
  return res.status(410).json({
    success: false,
    expired: true,
    error: 'Audio file expired or not found.',
    message: 'Generated audio files are temporarily stored on the server for 24 hours to conserve storage. The text prompt, voice model, and settings remain permanently saved in your database history.'
  });
});

app.use('/uploads', (req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}, express.static(path.join(__dirname, 'uploads'), staticAudioOptions));

app.use(express.static(__dirname));

// Helper: Determine python executable path (checks Docker venv, local venv, and system paths)
const getPythonExecutable = () => {
  if (process.env.PYTHON_PATH) {
    if (fs.existsSync(process.env.PYTHON_PATH)) return process.env.PYTHON_PATH;
    try {
      const { execSync } = require('child_process');
      execSync(`"${process.env.PYTHON_PATH}" --version`, { stdio: 'ignore' });
      return process.env.PYTHON_PATH;
    } catch (e) {}
  }

  // Check Docker / Linux virtual environments
  const optVenvPython = '/opt/venv/bin/python';
  if (fs.existsSync(optVenvPython)) return optVenvPython;

  const venvPythonWin = path.join(__dirname, 'venv', 'Scripts', 'python.exe');
  const venvPythonUnix = path.join(__dirname, 'venv', 'bin', 'python');
  if (fs.existsSync(venvPythonWin)) return venvPythonWin;
  if (fs.existsSync(venvPythonUnix)) return venvPythonUnix;

  const { execSync } = require('child_process');

  // Test python3 command in PATH
  try {
    execSync('python3 --version', { stdio: 'ignore' });
    return 'python3';
  } catch (e) {}

  // Test python command in PATH
  try {
    execSync('python --version', { stdio: 'ignore' });
    return 'python';
  } catch (e) {}

  // Common Linux paths
  if (fs.existsSync('/usr/bin/python3')) return '/usr/bin/python3';
  if (fs.existsSync('/usr/local/bin/python3')) return '/usr/local/bin/python3';
  if (fs.existsSync('/root/.nix-profile/bin/python3')) return '/root/.nix-profile/bin/python3';
  if (fs.existsSync('/usr/bin/python')) return '/usr/bin/python';

  return 'python3';
};

// Log resolved Python executable on server startup
const detectedPython = getPythonExecutable();
console.log(`[TTS Engine] Python runtime resolved to: ${detectedPython}`);
try {
  const { execSync } = require('child_process');
  const pVer = execSync(`"${detectedPython}" --version`, { encoding: 'utf8' }).trim();
  console.log(`[TTS Engine] Python version: ${pVer}`);
} catch (pErr) {
  console.warn(`[TTS Engine] Warning: Could not verify Python executable "${detectedPython}":`, pErr.message);
}

// Active background jobs tracked by deviceId
const activeJobs = new Map();

// =============================================================================
// PERSISTENT WARM PYTHON TTS WORKER DAEMON
// Keeps Python, Edge-TTS, and registries loaded in memory for sub-second synthesis
// =============================================================================
let ttsWorkerProcess = null;
let ttsWorkerReady = false;
const pendingWorkerRequests = new Map();
let workerLineBuffer = '';

const startTtsWorker = () => {
  const pythonBin = getPythonExecutable();
  const workerScript = path.join(__dirname, 'tts_worker.py');

  if (!fs.existsSync(workerScript)) {
    console.warn('[TTS Engine] tts_worker.py not found, will use per-request execution.');
    return;
  }

  try {
    ttsWorkerReady = false;
    ttsWorkerProcess = spawn(pythonBin, [workerScript], {
      cwd: __dirname,
      env: {
        ...process.env,
        COQUI_TOS_AGREED: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1'
      }
    });

    ttsWorkerProcess.stdout.on('data', (data) => {
      workerLineBuffer += data.toString();
      const lines = workerLineBuffer.split('\n');
      workerLineBuffer = lines.pop();

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line === 'READY') {
          ttsWorkerReady = true;
          console.log('[TTS Engine] Warm Python Daemon is READY and standing by for instant synthesis.');
          continue;
        }

        try {
          const res = JSON.parse(line);
          const reqId = res.id;
          if (reqId && pendingWorkerRequests.has(reqId)) {
            const { resolve, reject, timeoutId } = pendingWorkerRequests.get(reqId);
            clearTimeout(timeoutId);
            pendingWorkerRequests.delete(reqId);
            if (res.success) {
              resolve(res);
            } else {
              reject(new Error(res.error || 'TTS Worker synthesis failed.'));
            }
          }
        } catch (e) {
          console.warn('[TTS Engine] Non-JSON worker output:', line);
        }
      }
    });

    ttsWorkerProcess.stderr.on('data', (data) => {
      const errStr = data.toString().trim();
      if (errStr && !errStr.includes('UserWarning') && !errStr.includes('DeprecationWarning')) {
        console.warn('[TTS Worker Notice]:', errStr);
      }
    });

    ttsWorkerProcess.on('error', (err) => {
      console.error('[TTS Worker Error]:', err.message);
      ttsWorkerReady = false;
    });

    ttsWorkerProcess.on('exit', (code, signal) => {
      console.warn(`[TTS Engine] Worker exited (code: ${code}, signal: ${signal}). Auto-restarting in 1s...`);
      ttsWorkerReady = false;
      ttsWorkerProcess = null;

      for (const [reqId, { reject, timeoutId }] of pendingWorkerRequests.entries()) {
        clearTimeout(timeoutId);
        reject(new Error('TTS Worker process exited unexpectedly.'));
      }
      pendingWorkerRequests.clear();

      setTimeout(startTtsWorker, 1000);
    });
  } catch (err) {
    console.error('[TTS Engine] Failed to spawn warm worker daemon:', err.message);
    ttsWorkerReady = false;
  }
};

startTtsWorker();

/**
 * Cold start direct runner fallback using execFile with automated offline speech.
 */
const runDirectRunner = ({ id, text, referenceVoicePath, language, targetAudioPath, options }) => {
  return new Promise((resolve, reject) => {
    const pythonBin = getPythonExecutable();
    const runnerScript = path.join(__dirname, 'tts_runner.py');
    const timestamp = Date.now();
    const tempScriptPath = path.join(tempDir, `temp_script_${timestamp}_${Math.random().toString(36).substring(7)}.txt`);
    const tempOptionsPath = path.join(tempDir, `temp_opts_${timestamp}_${Math.random().toString(36).substring(7)}.json`);

    fs.writeFileSync(tempScriptPath, text.trim(), 'utf8');
    fs.writeFileSync(tempOptionsPath, JSON.stringify(options || {}), 'utf8');

    const args = [
      runnerScript,
      tempScriptPath,
      referenceVoicePath,
      language,
      targetAudioPath,
      tempOptionsPath
    ];

    const runnerTimeoutMs = Math.max(120000, Math.min(300000, Math.ceil((text || '').length * 80)));
    const execOptions = {
      cwd: __dirname,
      timeout: runnerTimeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        COQUI_TOS_AGREED: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1'
      }
    };

    execFile(pythonBin, args, execOptions, (error, stdout, stderr) => {
      if (fs.existsSync(tempScriptPath)) {
        try { fs.unlinkSync(tempScriptPath); } catch (e) {}
      }
      if (fs.existsSync(tempOptionsPath)) {
        try { fs.unlinkSync(tempOptionsPath); } catch (e) {}
      }

      if (error) {
        let cleanErr = stderr || error.message;
        const failMatch = stderr && stderr.match(/Voice generation failed:\s*(.+)/);
        if (failMatch && failMatch[1]) {
          cleanErr = failMatch[1].trim();
        }
        return reject(new Error(cleanErr));
      }
      resolve({ success: true, stdout, time: 'fallback' });
    });
  });
};

/**
 * Execute speech synthesis via the warm worker with zero-delay auto-recovery fallback.
 */
const synthesizeSpeech = ({ id, text, referenceVoicePath, language, targetAudioPath, options }) => {
  // 1. Primary: Use persistent warm worker for instant speed
  if (ttsWorkerProcess && ttsWorkerReady) {
    return new Promise((resolve, reject) => {
      let settled = false;

      // Dynamic safety timeout proportional to script length (minimum 120s, up to 300s for large scripts)
      const workerTimeoutMs = Math.max(120000, Math.min(300000, Math.ceil((text || '').length * 80)));
      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (pendingWorkerRequests.has(id)) {
          pendingWorkerRequests.delete(id);
        }
        console.warn(`[TTS Engine] Worker took >${workerTimeoutMs / 1000}s for ${id}. Seamlessly recovering via direct runner...`);
        runDirectRunner({ id, text, referenceVoicePath, language, targetAudioPath, options })
          .then(resolve)
          .catch(reject);
      }, workerTimeoutMs);

      pendingWorkerRequests.set(id, {
        resolve: (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve(val);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          console.warn(`[TTS Engine] Worker notice for ${id}: ${err.message}. Seamlessly recovering via direct runner...`);
          runDirectRunner({ id, text, referenceVoicePath, language, targetAudioPath, options })
            .then(resolve)
            .catch(reject);
        },
        timeoutId
      });

      const payload = {
        id,
        text,
        referenceVoice: referenceVoicePath,
        language,
        outputPath: targetAudioPath,
        options
      };

      try {
        ttsWorkerProcess.stdin.write(JSON.stringify(payload) + '\n');
      } catch (writeErr) {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        pendingWorkerRequests.delete(id);
        console.warn(`[TTS Engine] Stdin write error. Using direct runner: ${writeErr.message}`);
        runDirectRunner({ id, text, referenceVoicePath, language, targetAudioPath, options })
          .then(resolve)
          .catch(reject);
      }
    });
  }

  // 2. Direct runner fallback if worker process not currently ready
  return runDirectRunner({ id, text, referenceVoicePath, language, targetAudioPath, options });
};

// History management: Server-side history is disabled; history is stored purely in client browser localStorage
const readHistory = () => [];
const appendHistory = () => {};

// Configure Multer storage for voice sample uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, voicesDir);
  },
  filename: (req, file, cb) => {
    const baseName = path.parse(file.originalname).name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeName = `${baseName}_${Date.now()}.wav`;
    cb(null, safeName);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB max
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.wav' || file.mimetype === 'audio/wav' || file.mimetype === 'audio/x-wav') {
      cb(null, true);
    } else {
      cb(new Error('Only .wav audio files are allowed.'));
    }
  }
});

/**
 * GET /api/health
 * Health check endpoint for frontend connectivity indicator
 */
app.get('/api/health', async (req, res) => {
  const dbStatus = await checkDatabaseConnection();
  const voices = fs.readdirSync(voicesDir).filter(f => f.toLowerCase().endsWith('.wav'));
  res.json({
    status: 'ok',
    serverTime: new Date().toISOString(),
    database: dbStatus.connected ? 'connected' : 'disconnected',
    databaseError: dbStatus.error || null,
    voicesAvailable: voices.length,
    ttsWorkerReady: ttsWorkerReady,
    pythonExecutable: getPythonExecutable()
  });
});

/**
 * GET /api/voices
 * Lists all available .wav reference voice files and rich registry metadata from Railway PostgreSQL
 */
app.get('/api/voices', async (req, res) => {
  try {
    const files = fs.readdirSync(voicesDir).filter(file => file.toLowerCase().endsWith('.wav'));
    let registry = [];

    // 1. Fetch primary voice directory from PostgreSQL database
    try {
      const dbVoices = await prisma.voice.findMany({
        orderBy: { name: 'asc' }
      });
      if (dbVoices && dbVoices.length > 0) {
        registry = dbVoices.map(v => ({
          id: v.slug,
          name: v.name,
          filename: v.filename,
          category: v.category || 'General',
          language: v.language || 'English',
          languageCode: v.languageCode || 'en',
          gender: v.gender || 'Unknown',
          neuralVoice: v.neuralVoice,
          description: v.description,
          tags: v.tags || [],
          previewText: v.previewText,
          isCustom: v.isCustom,
          userId: v.userId
        }));
      }
    } catch (dbErr) {
      console.warn('[DB Notice] Could not read voices from PostgreSQL, checking file fallback:', dbErr.message);
    }

    // 2. File fallback if DB query returned empty
    if (registry.length === 0 && fs.existsSync(registryFile)) {
      try {
        registry = JSON.parse(fs.readFileSync(registryFile, 'utf8') || '[]');
      } catch (e) {
        console.error('Error reading voices_registry.json:', e);
      }
    }

    const categories = Array.from(new Set(registry.map(v => v.category).filter(Boolean)));
    const languages = Array.from(new Set(registry.map(v => v.language).filter(Boolean)));

    res.json({
      voices: files,
      registry: registry,
      totalVoices: registry.length || files.length,
      categories: categories,
      languages: languages
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve voice samples.' });
  }
});

/**
 * POST /api/upload-voice
 * Accepts a .wav file upload and stores it inside voices/ (Requires Authenticated User)
 */
app.post('/api/upload-voice', authenticateToken, upload.single('voiceSample'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Please select a valid .wav audio file to upload.' });
  }

  const cleanBaseName = path.parse(req.file.originalname).name.replace(/[^a-zA-Z0-9_\-\s]/g, '').trim();
  const voiceName = cleanBaseName || 'Custom Cloned Voice';
  const slug = `custom-${Date.now()}-${Math.random().toString(36).substring(7)}`;

  // Store custom voice record in Railway PostgreSQL database
  try {
    await prisma.voice.create({
      data: {
        slug,
        name: `${voiceName} (Custom)`,
        filename: req.file.filename,
        category: 'Custom Cloned',
        language: 'Multilingual',
        languageCode: 'en',
        gender: 'Custom',
        description: `Custom cloned voice uploaded by ${req.user.name || req.user.email}`,
        tags: ['Custom', 'Cloned', 'User Upload'],
        isCustom: true,
        userId: req.user.id
      }
    });
  } catch (dbErr) {
    console.warn('[DB Error] Failed to persist custom voice record:', dbErr.message);
  }

  console.log(`New reference voice uploaded by ${req.user.email}: ${req.file.filename}`);
  return res.json({
    success: true,
    message: 'Voice sample uploaded and saved to your voice library!',
    filename: req.file.filename,
    voiceName: `${voiceName} (Custom)`
  });
});

/**
 * GET /api/history
 * Generation history is stored purely on the client side (browser localStorage).
 * Returns empty history to ensure no server-side history persists or leaks across users.
 */
app.get('/api/history', (req, res) => {
  const { deviceId } = req.query;
  const deviceActiveJobs = deviceId
    ? Array.from(activeJobs.values()).filter(item => item.deviceId === deviceId && item.status === 'generating')
    : [];
  return res.json({ history: [], activeJobs: deviceActiveJobs });
});

/**
 * GET /api/job-status/:jobId & GET /api/jobs/:jobId
 * Returns current status of a generation job (generating, completed, failed)
 * Allows client to survive browser refreshes and reconnect to in-progress synthesis.
 */
app.get(['/api/job-status/:jobId', '/api/jobs/:jobId'], optionalAuth, async (req, res) => {
  const { jobId } = req.params;
  if (!jobId) {
    return res.status(400).json({ success: false, error: 'Job ID required.' });
  }

  // 1. Look in activeJobs memory cache
  if (activeJobs.has(jobId)) {
    const job = activeJobs.get(jobId);
    return res.json({ success: true, job });
  }

  // 2. Check Database record if server restarted or job purged from memory
  try {
    const record = await prisma.generation.findUnique({
      where: { id: jobId }
    });
    if (record) {
      const filename = path.basename(record.audioUrl || `output_${record.id}.mp3`);
      const fileExists = fs.existsSync(path.join(audioDir, filename));
      if (fileExists) {
        return res.json({
          success: true,
          job: {
            id: record.id,
            status: 'completed',
            audioUrl: record.audioUrl,
            referenceVoice: record.referenceVoice,
            text: record.text,
            speed: record.speed,
            pitch: record.pitch,
            pause: record.pause,
            charsUsed: record.charsUsed,
            historyRecord: {
              id: record.id,
              userId: record.userId,
              deviceId: record.deviceId,
              timestamp: record.createdAt ? record.createdAt.toISOString() : new Date().toISOString(),
              text: record.text,
              referenceVoice: record.referenceVoice,
              audioUrl: record.audioUrl,
              speed: record.speed,
              pitch: record.pitch,
              pause: record.pause,
              status: 'ready'
            }
          }
        });
      }
    }
  } catch (e) {}

  return res.json({
    success: false,
    status: 'not_found',
    error: 'Job not found or synthesis has expired.'
  });
});


/**
 * DELETE /api/history & POST /api/history/clear
 * Deletes associated audio files on request and returns success
 */
app.all(['/api/history', '/api/history/clear'], async (req, res) => {
  try {
    const itemId = req.query.itemId || req.body?.itemId;
    if (itemId) {
      const filename = `output_${itemId}.mp3`;
      const filePath = path.join(audioDir, filename);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) {}
      }
      try {
        await prisma.generation.deleteMany({ where: { id: itemId } });
      } catch (e) {}
    }

    return res.json({
      success: true,
      message: 'History cleared successfully.'
    });
  } catch (err) {
    return res.json({ success: true });
  }
});


/**
 * POST /api/clone-voice & POST /api/generate
 * Executes speech synthesis using warm worker / fallback runner with emotion & acoustic modulation
 */
app.post(['/api/clone-voice', '/api/generate'], ttsLimiter, optionalAuth, async (req, res) => {
  const {
    text,
    referenceVoice,
    speed = -8,
    pitch = -4,
    pause = 0.22,
    deviceId = 'anonymous',
    language = null
  } = req.body;

  if (!text || !text.trim()) {
    return res.status(400).json({ error: 'Text prompt is required.' });
  }

  const scriptLength = text.trim().length;

  // Maximum script length check against dynamic subscription plan limits
  const userPlan = req.user ? (req.user.plan || 'Free') : 'Free';
  const maxAllowedChars = await getDynamicPlanMaxChars(userPlan);
  if (scriptLength > maxAllowedChars) {
    return res.status(400).json({
      success: false,
      error: `Script length (${scriptLength.toLocaleString()} characters) exceeds the maximum allowed limit of ${maxAllowedChars.toLocaleString()} characters for your ${userPlan} plan.`
    });
  }

  // Account Status & Credit verification for authenticated users
  if (req.user) {
    req.user = await checkAndExpireUser(req.user);

    if (req.user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        error: 'Your account has been suspended by an administrator. Generation is disabled.'
      });
    }

    if (req.user.credits < scriptLength) {
      const isExpired = req.user.plan === 'Free' && req.user.credits === 0;
      return res.status(402).json({
        success: false,
        error: isExpired
          ? 'Your 30-day character credits subscription has expired. Please upgrade or renew your package on the Pricing page to continue generating voiceovers.'
          : `Insufficient credits. This generation requires ${scriptLength.toLocaleString()} characters, but your account only has ${req.user.credits.toLocaleString()} credits. Please upgrade your package on the Pricing page.`
      });
    }
  }

  // Flexible Voice Resolution: filename, id, name, or fallback
  let resolvedVoiceFilename = null;
  const cleanVoiceInput = (referenceVoice || '').trim();

  // 1. Direct file match in voices directory
  if (cleanVoiceInput && fs.existsSync(path.join(voicesDir, path.basename(cleanVoiceInput)))) {
    resolvedVoiceFilename = path.basename(cleanVoiceInput);
  } else if (cleanVoiceInput && fs.existsSync(path.join(voicesDir, `${path.basename(cleanVoiceInput)}.wav`))) {
    resolvedVoiceFilename = `${path.basename(cleanVoiceInput)}.wav`;
  }

  // 2. Registry match by id, name, or filename
  let registryMatch = null;
  let registry = [];
  if (fs.existsSync(registryFile)) {
    try {
      registry = JSON.parse(fs.readFileSync(registryFile, 'utf8') || '[]');
      registryMatch = registry.find(v => 
        v.filename === cleanVoiceInput ||
        v.name === cleanVoiceInput ||
        v.id === cleanVoiceInput ||
        v.name.toLowerCase() === cleanVoiceInput.toLowerCase() ||
        (v.filename && v.filename.toLowerCase() === cleanVoiceInput.toLowerCase())
      );
      if (registryMatch && registryMatch.filename && fs.existsSync(path.join(voicesDir, registryMatch.filename))) {
        resolvedVoiceFilename = registryMatch.filename;
      }
    } catch (e) {}
  }

  // 3. Case-insensitive filesystem fallback
  if (!resolvedVoiceFilename) {
    try {
      const allFiles = fs.readdirSync(voicesDir);
      const lowerInput = cleanVoiceInput.toLowerCase();
      const found = allFiles.find(f => f.toLowerCase() === lowerInput || f.toLowerCase() === `${lowerInput}.wav`);
      if (found) resolvedVoiceFilename = found;
    } catch (e) {}
  }

  // 4. Default fallback: Adam (Deep Narration) or first available voice in voicesDir
  if (!resolvedVoiceFilename) {
    const defaultAdam = 'Adam (Deep Narration - ElevenLabs Style).wav';
    if (fs.existsSync(path.join(voicesDir, defaultAdam))) {
      resolvedVoiceFilename = defaultAdam;
    } else {
      const allWavs = fs.readdirSync(voicesDir).filter(f => f.toLowerCase().endsWith('.wav'));
      if (allWavs.length > 0) resolvedVoiceFilename = allWavs[0];
    }
  }

  if (!resolvedVoiceFilename) {
    return res.status(404).json({ error: 'No voice samples found on server.' });
  }

  const absoluteVoicePath = path.join(voicesDir, resolvedVoiceFilename);

  // Detect language from registry if not explicitly provided
  let detectedLang = language || 'en';
  if (!language && registry.length > 0) {
    const match = registryMatch || registry.find(v => v.filename === resolvedVoiceFilename || v.name === resolvedVoiceFilename);
    if (match && match.languageCode) {
      detectedLang = match.languageCode;
    }
  }

  const timestamp = Date.now();
  const rawJobId = req.body.jobId;
  const jobId = (rawJobId && typeof rawJobId === 'string' && rawJobId.startsWith('conv_'))
    ? rawJobId
    : `conv_${timestamp}`;
  const audioFilename = `output_${timestamp}.mp3`;
  const targetAudioPath = path.join(audioDir, audioFilename);
  const audioUrl = `/audio/${audioFilename}`;

  const optionsPayload = {
    speed: (speed !== undefined && speed !== null) ? parseInt(speed) : -8,
    pitch: (pitch !== undefined && pitch !== null) ? parseInt(pitch) : -4,
    pause: parseFloat(pause) || 0.22
  };

  // Register in activeJobs so frontend polling can see in-progress generation
  activeJobs.set(jobId, {
    id: jobId,
    deviceId: deviceId,
    userId: req.user ? req.user.id : null,
    timestamp: new Date().toISOString(),
    text: text.trim().length > 120 ? text.trim().substring(0, 120) + '...' : text.trim(),
    referenceVoice: resolvedVoiceFilename,
    audioUrl: audioUrl,
    speed: optionsPayload.speed,
    pitch: optionsPayload.pitch,
    pause: optionsPayload.pause,
    status: 'generating',
    createdAt: Date.now()
  });

  try {
    console.log(`[TTS Engine] Synthesizing voice "${resolvedVoiceFilename}" (${detectedLang}) for device ${deviceId} [Job: ${jobId}]...`);
    const t0 = Date.now();
    const result = await synthesizeSpeech({
      id: jobId,
      text: text.trim(),
      referenceVoicePath: absoluteVoicePath,
      language: detectedLang,
      targetAudioPath: targetAudioPath,
      options: optionsPayload
    });

    const elapsedMs = Date.now() - t0;
    console.log(`[TTS Engine] Completed in ${elapsedMs}ms: ${audioFilename} [Job: ${jobId}]`);

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const historyEntry = {
      id: jobId,
      userId: req.user ? req.user.id : null,
      deviceId: deviceId,
      timestamp: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      isExpired: false,
      text: text.trim().length > 120 ? text.trim().substring(0, 120) + '...' : text.trim(),
      referenceVoice: resolvedVoiceFilename,
      audioUrl: audioUrl,
      speed: optionsPayload.speed,
      pitch: optionsPayload.pitch,
      pause: optionsPayload.pause,
      status: 'ready'
    };

    // Atomically deduct credits and record in PostgreSQL database if authenticated
    let remainingCredits = req.user ? req.user.credits : null;
    if (req.user) {
      try {
        const updated = await prisma.user.update({
          where: { id: req.user.id },
          data: { credits: { decrement: scriptLength } },
          select: { credits: true }
        });
        remainingCredits = updated.credits;
      } catch (e) {
        console.warn('[DB Error] Credit deduction failed:', e.message);
      }
    }

    try {
      await prisma.generation.create({
        data: {
          id: jobId,
          userId: req.user ? req.user.id : null,
          deviceId: deviceId,
          text: text.trim().slice(0, 500),
          referenceVoice: resolvedVoiceFilename,
          audioUrl: audioUrl,
          speed: optionsPayload.speed,
          pitch: optionsPayload.pitch,
          pause: optionsPayload.pause,
          charsUsed: scriptLength,
          expiresAt: expiresAt,
          isExpired: false
        }
      });
    } catch (e) {
      // Non-blocking log
    }

    // Retain completed job in memory for 30 minutes so reloaded clients / polling can fetch it
    const completedJob = {
      id: jobId,
      userId: req.user ? req.user.id : null,
      deviceId: deviceId,
      timestamp: new Date().toISOString(),
      status: 'completed',
      audioUrl: audioUrl,
      historyRecord: historyEntry,
      duration: `${(elapsedMs / 1000).toFixed(2)}s`,
      charsUsed: scriptLength,
      remainingCredits: remainingCredits,
      referenceVoice: resolvedVoiceFilename,
      text: historyEntry.text,
      speed: optionsPayload.speed,
      pitch: optionsPayload.pitch,
      pause: optionsPayload.pause,
      completedAt: Date.now()
    };
    activeJobs.set(jobId, completedJob);
    setTimeout(() => {
      if (activeJobs.has(jobId) && activeJobs.get(jobId).status === 'completed') {
        activeJobs.delete(jobId);
      }
    }, 30 * 60 * 1000);

    if (!res.headersSent) {
      return res.json({
        success: true,
        jobId: jobId,
        audioUrl: audioUrl,
        historyRecord: historyEntry,
        duration: `${(elapsedMs / 1000).toFixed(2)}s`,
        charsUsed: scriptLength,
        remainingCredits: remainingCredits
      });
    }
  } catch (error) {
    activeJobs.set(jobId, {
      id: jobId,
      deviceId: deviceId,
      status: 'failed',
      error: error.message || 'Voice cloning generation failed.',
      failedAt: Date.now()
    });
    setTimeout(() => {
      if (activeJobs.has(jobId) && activeJobs.get(jobId).status === 'failed') {
        activeJobs.delete(jobId);
      }
    }, 10 * 60 * 1000);

    console.error('[TTS Engine] Synthesis failed:', error.message);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        jobId: jobId,
        error: 'Voice cloning generation failed.',
        details: error.message
      });
    }
  }
});

/**
 * =============================================================================
 * KOKORO VOICES (separate page/engine; Studio Edge voices untouched)
 * Kokoro-82M v1.0 preset voices via kokoro_runner.py (CPU, no cloning).
 * Credits, plan character limits, auth and history behave exactly like the
 * Studio /api/generate endpoint: 1 credit per character for signed-in users.
 * =============================================================================
 */
const KOKORO_PREFIX_META = {
  af: { group: 'American English', lang: 'en-us', label: 'American' },
  am: { group: 'American English', lang: 'en-us', label: 'American' },
  bf: { group: 'British English', lang: 'en-gb', label: 'British' },
  bm: { group: 'British English', lang: 'en-gb', label: 'British' },
  ef: { group: 'Spanish', lang: 'es', label: 'Spanish' },
  em: { group: 'Spanish', lang: 'es', label: 'Spanish' },
  ff: { group: 'French', lang: 'fr-fr', label: 'French' },
  hf: { group: 'Hindi', lang: 'hi', label: 'Hindi' },
  hm: { group: 'Hindi', lang: 'hi', label: 'Hindi' },
  if: { group: 'Italian', lang: 'it', label: 'Italian' },
  im: { group: 'Italian', lang: 'it', label: 'Italian' },
  jf: { group: 'Japanese', lang: 'ja', label: 'Japanese' },
  jm: { group: 'Japanese', lang: 'ja', label: 'Japanese' },
  pf: { group: 'Brazilian Portuguese', lang: 'pt-br', label: 'Brazilian Portuguese' },
  pm: { group: 'Brazilian Portuguese', lang: 'pt-br', label: 'Brazilian Portuguese' },
  zf: { group: 'Mandarin Chinese', lang: 'zh', label: 'Mandarin' },
  zm: { group: 'Mandarin Chinese', lang: 'zh', label: 'Mandarin' }
};

// All 54 Kokoro-82M v1.0 preset voices, best-graded first within each group
const KOKORO_VOICE_IDS = [
  'af_heart', 'af_bella', 'af_nicole', 'af_aoede', 'af_kore', 'af_sarah', 'af_nova',
  'af_sky', 'af_alloy', 'af_jessica', 'af_river',
  'am_michael', 'am_fenrir', 'am_puck', 'am_echo', 'am_eric', 'am_liam',
  'am_onyx', 'am_adam', 'am_santa',
  'bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily',
  'bm_george', 'bm_fable', 'bm_lewis', 'bm_daniel',
  'ef_dora', 'em_alex', 'em_santa',
  'ff_siwis',
  'hf_alpha', 'hf_beta', 'hm_omega', 'hm_psi',
  'if_sara', 'im_nicola',
  'jf_alpha', 'jf_gongitsune', 'jf_nezumi', 'jf_tebukuro', 'jm_kumo',
  'pf_dora', 'pm_alex', 'pm_santa',
  'zf_xiaobei', 'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi',
  'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang'
];

const KOKORO_VOICES = KOKORO_VOICE_IDS.map((id) => {
  const meta = KOKORO_PREFIX_META[id.slice(0, 2)];
  const rawName = id.split('_')[1] || id;
  const name = rawName.charAt(0).toUpperCase() + rawName.slice(1);
  const gender = id[1] === 'f' ? 'Female' : 'Male';
  return {
    id,
    name,
    gender,
    group: meta.group,
    lang: meta.lang,
    displayName: `${name} — ${meta.label} ${gender}`
  };
});
const KOKORO_VOICE_MAP = new Map(KOKORO_VOICES.map((v) => [v.id, v]));

const kokoroPreviewDir = path.join(audioDir, 'kokoro-previews');
if (!fs.existsSync(kokoroPreviewDir)) fs.mkdirSync(kokoroPreviewDir, { recursive: true });

// Kokoro loads a ~1GB model per process and synthesizes at roughly real-time
// speed on CPU, so generations are serialized (one at a time) to protect RAM.
// Extra requests wait in line instead of spawning parallel model processes.
let kokoroQueueTail = Promise.resolve();
const runKokoroSerialized = (taskFn) => {
  const run = kokoroQueueTail.then(taskFn, taskFn);
  kokoroQueueTail = run.catch(() => {});
  return run;
};

/**
 * Spawn kokoro_runner.py for one synthesis (mirrors runDirectRunner).
 * options: { speed: multiplier 0.5-2.0, pause: seconds between chunks }
 */
const runKokoroRunner = ({ text, voice, lang, targetAudioPath, options }) => {
  return new Promise((resolve, reject) => {
    const pythonBin = getPythonExecutable();
    const runnerScript = path.join(__dirname, 'kokoro_runner.py');
    const timestamp = Date.now();
    const tempScriptPath = path.join(tempDir, `temp_kokoro_script_${timestamp}_${Math.random().toString(36).substring(7)}.txt`);
    const tempOptionsPath = path.join(tempDir, `temp_kokoro_opts_${timestamp}_${Math.random().toString(36).substring(7)}.json`);

    fs.writeFileSync(tempScriptPath, text.trim(), 'utf8');
    fs.writeFileSync(tempOptionsPath, JSON.stringify(options || {}), 'utf8');

    const args = [runnerScript, tempScriptPath, voice, lang, targetAudioPath, tempOptionsPath];

    // Kokoro CPU synthesis is roughly real-time (~60ms/char measured locally,
    // plus model load). Allow generous headroom for long scripts.
    const runnerTimeoutMs = Math.max(180000, Math.min(3600000, Math.ceil((text || '').length * 150) + 120000));
    const execOptions = {
      cwd: __dirname,
      timeout: runnerTimeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1'
      }
    };

    execFile(pythonBin, args, execOptions, (error, stdout, stderr) => {
      if (fs.existsSync(tempScriptPath)) {
        try { fs.unlinkSync(tempScriptPath); } catch (e) {}
      }
      if (fs.existsSync(tempOptionsPath)) {
        try { fs.unlinkSync(tempOptionsPath); } catch (e) {}
      }

      if (error) {
        let cleanErr = stderr || error.message;
        const failMatch = (stdout || '').match(/Voice generation failed:\s*(.+)/) ||
          (stderr || '').match(/Voice generation failed:\s*(.+)/);
        if (failMatch && failMatch[1]) {
          cleanErr = failMatch[1].trim();
        }
        return reject(new Error(cleanErr));
      }
      resolve({ success: true, stdout });
    });
  });
};

/**
 * GET /api/kokoro/voices
 * Lists the 54 Kokoro preset voices grouped by language/accent.
 */
app.get('/api/kokoro/voices', (req, res) => {
  const groups = [];
  const byGroup = new Map();
  for (const voice of KOKORO_VOICES) {
    if (!byGroup.has(voice.group)) {
      const entry = { group: voice.group, lang: voice.lang, voices: [] };
      byGroup.set(voice.group, entry);
      groups.push(entry);
    }
    byGroup.get(voice.group).voices.push(voice);
  }
  return res.json({ success: true, voices: KOKORO_VOICES, groups, totalVoices: KOKORO_VOICES.length });
});

const KOKORO_PREVIEW_TEXT = {
  'en-us': (name) => `Hello, this is ${name}, one of the Kokoro voices. Natural, warm and clear.`,
  'en-gb': (name) => `Hello, this is ${name}, one of the Kokoro voices. Natural, warm and clear.`,
  'es': () => 'Hola, esta es una de las voces de Kokoro. Natural, cálida y clara.',
  'fr-fr': () => 'Bonjour, voici une des voix de Kokoro. Naturelle, chaleureuse et claire.',
  'hi': () => 'नमस्ते, यह कोकोरो की एक आवाज़ है। स्वाभाविक, गर्म और स्पष्ट।',
  'it': () => 'Ciao, questa è una delle voci di Kokoro. Naturale, calda e chiara.',
  'ja': () => 'こんにちは、これはココロの声の一つです。自然で温かく、明瞭です。',
  'pt-br': () => 'Olá, esta é uma das vozes do Kokoro. Natural, calorosa e clara.',
  'zh': () => '你好，这是 Kokoro 的声音之一。自然、温暖、清晰。'
};

/**
 * POST /api/kokoro/preview
 * Free short voice sample, generated on demand once per voice and then
 * served from the audio/kokoro-previews cache. No credits are charged
 * (mirrors the Studio page's free "Listen Sample" preview).
 */
app.post('/api/kokoro/preview', ttsLimiter, optionalAuth, async (req, res) => {
  const voiceId = (req.body?.voice || '').trim();
  const voice = KOKORO_VOICE_MAP.get(voiceId);
  if (!voice) {
    return res.status(400).json({ success: false, error: 'Unknown Kokoro voice.' });
  }

  const previewFilename = `${voice.id}.mp3`;
  const previewPath = path.join(kokoroPreviewDir, previewFilename);
  const previewUrl = `/audio/kokoro-previews/${previewFilename}`;

  if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) {
    return res.json({ success: true, audioUrl: previewUrl, voice: voice.id, cached: true });
  }

  try {
    const previewText = (KOKORO_PREVIEW_TEXT[voice.lang] || KOKORO_PREVIEW_TEXT['en-us'])(voice.name);
    await runKokoroSerialized(() => {
      // Re-check inside the queue: a parallel request may have created it
      if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) return Promise.resolve();
      return runKokoroRunner({
        text: previewText,
        voice: voice.id,
        lang: voice.lang,
        targetAudioPath: previewPath,
        options: { speed: 1.0, pause: 0.22 }
      });
    });
    return res.json({ success: true, audioUrl: previewUrl, voice: voice.id, cached: false });
  } catch (error) {
    console.error('[Kokoro] Preview failed:', error.message);
    return res.status(500).json({ success: false, error: 'Kokoro preview failed.', details: error.message });
  }
});

/**
 * POST /api/kokoro/generate
 * Kokoro synthesis with the exact Studio rules: optional auth, plan
 * maxCharsPerGen limit, suspended-account block, 1 credit per character
 * for signed-in users, active-job tracking and generation history record.
 */
app.post('/api/kokoro/generate', ttsLimiter, optionalAuth, async (req, res) => {
  const {
    text,
    voice: voiceInput,
    speed = 0,
    pause = 0.22,
    deviceId = 'anonymous'
  } = req.body;

  if (!text || !text.trim()) {
    return res.status(400).json({ error: 'Text prompt is required.' });
  }

  const voice = KOKORO_VOICE_MAP.get((voiceInput || '').trim());
  if (!voice) {
    return res.status(400).json({ success: false, error: 'Please select a valid Kokoro voice.' });
  }

  const scriptLength = text.trim().length;

  // Maximum script length check against dynamic subscription plan limits
  const userPlan = req.user ? (req.user.plan || 'Free') : 'Free';
  const maxAllowedChars = await getDynamicPlanMaxChars(userPlan);
  if (scriptLength > maxAllowedChars) {
    return res.status(400).json({
      success: false,
      error: `Script length (${scriptLength.toLocaleString()} characters) exceeds the maximum allowed limit of ${maxAllowedChars.toLocaleString()} characters for your ${userPlan} plan.`
    });
  }

  // Account Status & Credit verification for authenticated users
  if (req.user) {
    req.user = await checkAndExpireUser(req.user);

    if (req.user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        error: 'Your account has been suspended by an administrator. Generation is disabled.'
      });
    }

    if (req.user.credits < scriptLength) {
      const isExpired = req.user.plan === 'Free' && req.user.credits === 0;
      return res.status(402).json({
        success: false,
        error: isExpired
          ? 'Your 30-day character credits subscription has expired. Please upgrade or renew your package on the Pricing page to continue generating voiceovers.'
          : `Insufficient credits. This generation requires ${scriptLength.toLocaleString()} characters, but your account only has ${req.user.credits.toLocaleString()} credits. Please upgrade your package on the Pricing page.`
      });
    }
  }

  const timestamp = Date.now();
  const rawJobId = req.body.jobId;
  const jobId = (rawJobId && typeof rawJobId === 'string' && rawJobId.startsWith('conv_'))
    ? rawJobId
    : `conv_${timestamp}`;
  const audioFilename = `output_${timestamp}_kokoro.mp3`;
  const targetAudioPath = path.join(audioDir, audioFilename);
  const audioUrl = `/audio/${audioFilename}`;
  const referenceVoiceLabel = `Kokoro: ${voice.displayName}`;

  // Studio speed slider is a percentage (-30..+30); Kokoro takes a multiplier
  const speedPercent = Math.max(-30, Math.min(30, parseInt(speed) || 0));
  const optionsPayload = {
    speed: Math.max(0.5, Math.min(2.0, 1 + speedPercent / 100)),
    pause: Math.max(0, Math.min(1.5, parseFloat(pause) || 0.22))
  };

  // Register in activeJobs so frontend polling can see in-progress generation
  activeJobs.set(jobId, {
    id: jobId,
    deviceId: deviceId,
    userId: req.user ? req.user.id : null,
    timestamp: new Date().toISOString(),
    text: text.trim().length > 120 ? text.trim().substring(0, 120) + '...' : text.trim(),
    referenceVoice: referenceVoiceLabel,
    audioUrl: audioUrl,
    speed: speedPercent,
    pitch: 0,
    pause: optionsPayload.pause,
    status: 'generating',
    createdAt: Date.now()
  });

  // Kokoro synthesis is roughly real-time on CPU, so a long script takes
  // far longer than Railway's 5-minute no-data HTTP limit. Answer 202 at
  // once and synthesize in the background; the client polls
  // /api/job-status/:jobId (activeJobs) until completed/failed. This keeps
  // the full plan character limit usable instead of capping Kokoro lower.
  res.status(202).json({ success: true, jobId: jobId, status: 'generating' });

  (async () => {
  try {
    console.log(`[Kokoro] Synthesizing voice "${voice.id}" (${voice.lang}) for device ${deviceId} [Job: ${jobId}]...`);
    const t0 = Date.now();
    await runKokoroSerialized(() => runKokoroRunner({
      text: text.trim(),
      voice: voice.id,
      lang: voice.lang,
      targetAudioPath: targetAudioPath,
      options: optionsPayload
    }));

    const elapsedMs = Date.now() - t0;
    console.log(`[Kokoro] Completed in ${elapsedMs}ms: ${audioFilename} [Job: ${jobId}]`);

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const historyEntry = {
      id: jobId,
      userId: req.user ? req.user.id : null,
      deviceId: deviceId,
      timestamp: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      isExpired: false,
      text: text.trim().length > 120 ? text.trim().substring(0, 120) + '...' : text.trim(),
      referenceVoice: referenceVoiceLabel,
      audioUrl: audioUrl,
      speed: speedPercent,
      pitch: 0,
      pause: optionsPayload.pause,
      status: 'ready'
    };

    // Atomically deduct credits and record in PostgreSQL database if authenticated
    let remainingCredits = req.user ? req.user.credits : null;
    if (req.user) {
      try {
        const updated = await prisma.user.update({
          where: { id: req.user.id },
          data: { credits: { decrement: scriptLength } },
          select: { credits: true }
        });
        remainingCredits = updated.credits;
      } catch (e) {
        console.warn('[DB Error] Credit deduction failed:', e.message);
      }
    }

    try {
      await prisma.generation.create({
        data: {
          id: jobId,
          userId: req.user ? req.user.id : null,
          deviceId: deviceId,
          text: text.trim().slice(0, 500),
          referenceVoice: referenceVoiceLabel,
          audioUrl: audioUrl,
          speed: speedPercent,
          pitch: 0,
          pause: optionsPayload.pause,
          charsUsed: scriptLength,
          expiresAt: expiresAt,
          isExpired: false
        }
      });
    } catch (e) {
      // Non-blocking log
    }

    // Retain completed job in memory for 30 minutes so reloaded clients / polling can fetch it
    const completedJob = {
      id: jobId,
      userId: req.user ? req.user.id : null,
      deviceId: deviceId,
      timestamp: new Date().toISOString(),
      status: 'completed',
      audioUrl: audioUrl,
      historyRecord: historyEntry,
      duration: `${(elapsedMs / 1000).toFixed(2)}s`,
      charsUsed: scriptLength,
      remainingCredits: remainingCredits,
      referenceVoice: referenceVoiceLabel,
      text: historyEntry.text,
      speed: speedPercent,
      pitch: 0,
      pause: optionsPayload.pause,
      completedAt: Date.now()
    };
    activeJobs.set(jobId, completedJob);
    setTimeout(() => {
      if (activeJobs.has(jobId) && activeJobs.get(jobId).status === 'completed') {
        activeJobs.delete(jobId);
      }
    }, 30 * 60 * 1000);

    // Completion is reported via job-status polling (202 was already sent).
  } catch (error) {
    activeJobs.set(jobId, {
      id: jobId,
      deviceId: deviceId,
      status: 'failed',
      error: error.message || 'Kokoro voice generation failed.',
      failedAt: Date.now()
    });
    setTimeout(() => {
      if (activeJobs.has(jobId) && activeJobs.get(jobId).status === 'failed') {
        activeJobs.delete(jobId);
      }
    }, 10 * 60 * 1000);

    console.error('[Kokoro] Synthesis failed:', error.message);
    // Response already sent (202); failure is reported via job-status polling.
  }
  })();
});

/**
 * GET /api/audio/download/:id
 * Secure download endpoint with 24-hour retention window verification
 */
app.get('/api/audio/download/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Look up in PostgreSQL database
    let record = null;
    try {
      record = await prisma.generation.findUnique({ where: { id } });
    } catch (e) {}

    let filename = `output_${id}.mp3`;
    if (record && record.audioUrl) {
      filename = path.basename(record.audioUrl);
    } else if (id.endsWith('.mp3') || id.endsWith('.wav')) {
      filename = path.basename(id);
    }

    const filePath = path.join(audioDir, filename);

    // Check physical existence on disk
    if (!fs.existsSync(filePath)) {
      return res.status(410).json({
        success: false,
        expired: true,
        error: 'This audio file has expired and was automatically deleted after 24 hours to conserve server storage.',
        text: record ? record.text : null,
        referenceVoice: record ? record.referenceVoice : null,
        message: 'Your text script and generation metadata remain permanently saved in your account history.'
      });
    }

    const stats = fs.statSync(filePath);
    const ageMs = Date.now() - stats.mtimeMs;
    const maxAgeMs = 24 * 3600 * 1000;

    if (ageMs > maxAgeMs) {
      // File has exceeded 24 hours, purge it
      try { fs.unlinkSync(filePath); } catch (e) {}
      if (record) {
        await prisma.generation.update({ where: { id }, data: { isExpired: true } }).catch(() => {});
      }
      return res.status(410).json({
        success: false,
        expired: true,
        error: 'This audio file has expired (exceeded 24-hour storage window) and was removed from the server.',
        text: record ? record.text : null,
        referenceVoice: record ? record.referenceVoice : null,
        message: 'Your text script and generation metadata remain permanently saved in your account history.'
      });
    }

    const expiresAt = new Date(stats.mtimeMs + maxAgeMs);
    const hoursRemaining = Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / (3600 * 1000)));

    const downloadName = record?.referenceVoice 
      ? `sk_voiceclone_${record.referenceVoice.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.mp3`
      : `sk_voiceclone_${id}.mp3`;

    res.setHeader('Content-Type', filename.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('X-Storage-Policy', 'temporary-24h');
    res.setHeader('X-Expires-At', expiresAt.toISOString());
    res.setHeader('X-Hours-Remaining', hoursRemaining.toString());
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');

    return res.sendFile(filePath);
  } catch (err) {
    console.error('[Audio Download Error]:', err);
    return res.status(500).json({ success: false, error: 'Failed to process audio download.' });
  }
});

/**
 * DELETE /api/cleanup-audio
 * Server-side cleanup utility to delete old or all generated audio files (Protected: Admin Only)
 */
app.delete('/api/cleanup-audio', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { all, olderThanHours = 24 } = req.query;
    const result = await cleanupOldAudioFiles({
      olderThanHours: parseFloat(olderThanHours) || 24,
      audioDir,
      deleteAll: all === 'true'
    });

    return res.json({
      success: true,
      message: `Cleaned up ${result.deletedCount} audio file(s) (Freed ${result.freedMb} MB).`,
      deletedCount: result.deletedCount,
      freedMb: result.freedMb,
      remainingCount: result.remainingCount
    });
  } catch (err) {
    console.error('Cleanup operation failed:', err);
    return res.status(500).json({ error: 'Failed to clean audio storage.', details: err.message });
  }
});

// SPA Fallback: Serve frontend/dist/index.html for client-side routing
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/audio') || req.path.startsWith('/voices')) {
    return next();
  }
  const indexPath = path.join(frontendDist, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.status(200).send(`
    <!DOCTYPE html>
    <html>
      <head><title>SK - VoiceClone Studio</title></head>
      <body style="font-family:sans-serif;background:#09090b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
        <div style="text-align:center;max-width:500px;padding:24px;border:1px solid #27272a;border-radius:16px;background:#18181b;">
          <h2>SK - VoiceClone Studio Backend Active</h2>
          <p style="color:#a1a1aa;font-size:14px;">The API server is running, but the frontend build was not found in <code>frontend/dist</code>.</p>
          <p style="color:#a1a1aa;font-size:13px;">If you just deployed to Railway, ensure the build command <code>npm run build</code> ran during deployment.</p>
        </div>
      </body>
    </html>
  `);
});

// Multer & Error Handling Middleware
app.use((err, req, res, next) => {
  if (err) {
    return res.status(400).json({ error: err.message || 'Server error occurred.' });
  }
  next();
});

/**
 * Ensures the PostgreSQL database schema and tables exist on startup.
 * Includes retries to accommodate container boot and network proxy latency.
 * Automatically runs prisma db push if tables are not detected (e.g. initial Railway deployment).
 */
async function ensureDatabaseSchema() {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await prisma.user.findFirst({ select: { id: true } });
      console.log('[Database] PostgreSQL schema verified: tables operational.');
      return;
    } catch (err) {
      const isMissingTables = err.message && (
        err.message.includes('does not exist') || 
        err.message.includes('P2021') || 
        err.message.includes('relation')
      );

      if (isMissingTables) {
        console.log('[Database] PostgreSQL tables missing. Synchronizing schema via prisma db push...');
        try {
          const { execSync } = require('child_process');
          execSync('npx prisma db push --accept-data-loss', { stdio: 'inherit' });
          console.log('[Database] Schema successfully synchronized with PostgreSQL!');
          return;
        } catch (pushErr) {
          console.error('[Database Migration Error]:', pushErr.message);
        }
      } else {
        console.warn(`[Database Connectivity Attempt ${attempt}/${maxAttempts}]:`, err.message);
        if (attempt < maxAttempts) {
          console.log('[Database] Retrying database connection in 2 seconds...');
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    }
  }
}

// Start the Express server
const server = app.listen(PORT, async () => {
  console.log(`===============================================`);
  console.log(` AI Voice Cloning Backend Server Running!`);
  console.log(` URL: http://localhost:${PORT}`);
  console.log(` Voices directory: ${voicesDir}`);
  console.log(` Audio output directory: ${audioDir}`);
  console.log(` Python executable: ${getPythonExecutable()}`);
  console.log(`===============================================`);

  // Ensure database schema and tables exist in PostgreSQL
  await ensureDatabaseSchema();

  // Ensure superadmin account and default settings exist
  await bootstrapSuperadmin();

  // One-time migration: Studio plan character limit 7,000 -> 50,000
  await migrateStudioCharLimit();

  // Initialize temporary audio storage 24-hour auto-delete scheduler
  initScheduledCleanup({ intervalMinutes: 30, olderThanHours: 24 });

  // Sweep expired 30-day character credit subscriptions and schedule periodic sweeps
  try {
    await sweepExpiredSubscriptions();
    setInterval(sweepExpiredSubscriptions, 30 * 60 * 1000); // Check every 30 minutes
  } catch (e) {
    console.warn('[Subscription Scheduler Error]:', e.message);
  }
});

// Clean up child process on shutdown
const cleanUpWorker = () => {
  if (ttsWorkerProcess) {
    try {
      ttsWorkerProcess.kill();
    } catch (e) {}
    ttsWorkerProcess = null;
  }
};
process.on('SIGINT', () => { cleanUpWorker(); process.exit(0); });
process.on('SIGTERM', () => { cleanUpWorker(); process.exit(0); });
process.on('exit', cleanUpWorker);
