const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { jobs } = require('./state');
const { runExtraction, runProcessing } = require('./worker');

const app = express();
const basePort = parseInt(process.env.PORT, 10) || 5000;
const appRoot = path.resolve(__dirname, '..');
const MAX_ATTEMPTS = 20;

app.use(cors());
app.use(express.json());

// Serve output files for downloading
app.use('/api/download', express.static(path.join(__dirname, 'output')));

// Set up file upload with Multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, 'uploads'));
  },
  filename: (req, file, cb) => {
    const jobId = req.body.jobId || uuidv4();
    req.body.jobId = jobId; 
    cb(null, `${jobId}_${file.originalname}`);
  }
});
const upload = multer({ storage });

// 1. Upload API
app.post('/api/upload', upload.single('memo'), (req, res) => {
  try {
    const jobId = req.body.jobId;
    const memoFormat = req.body.memoFormat || 'old';
    const altText = req.body.altText || null;
    
    // Start background extraction
    setTimeout(() => {
        runExtraction(jobId, req.file ? req.file.filename : null, memoFormat, altText);
    }, 0);

    res.json({
      success: true,
      jobId,
      message: 'File uploaded and extraction started'
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 2. Process API (Accepts manual PDF uploads)
app.post('/api/process', upload.any(), (req, res) => {
  try {
    const { jobId, vetName, vaFileNumber, conditions, manualLinks, existingEsfFilename, existingSigFilename } = req.body;
    
    // Parse the conditions array from JSON
    const parsedConditions = JSON.parse(conditions || '[]');
    const parsedLinks = JSON.parse(manualLinks || '{}');

    // Map manual uploaded files to their conditions
    const manualFiles = {};
    let esfFilename = existingEsfFilename || null;
    let sigFilename = existingSigFilename || null;
    if (req.files) {
      req.files.forEach(file => {
        if (file.fieldname === 'esf') {
          esfFilename = file.filename;
        } else if (file.fieldname === 'sig') {
          sigFilename = file.filename;
        } else if (file.fieldname.startsWith('manual_')) {
          const condName = file.fieldname.replace('manual_', '');
          if (!manualFiles[condName]) manualFiles[condName] = [];
          manualFiles[condName].push(file.filename);
        }
      });
    }

    const jobData = {
      vet_name: vetName,
      va_file_number: vaFileNumber,
      conditions: parsedConditions,
      manualFiles,
      manualLinks: parsedLinks,
      esfFilename,
      sigFilename
    };

    // Start background processing
    setTimeout(() => {
        runProcessing(jobId, jobData);
    }, 0);
    
    res.json({ success: true, message: 'Job started in background' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 3. Status API
app.get('/api/status/:jobId', (req, res) => {
  try {
    const { jobId } = req.params;
    const type = req.query.type || 'process-pdf';
    
    const job = jobs[jobId];
    
    if (!job || job.type !== type) {
      return res.json({ status: 'not_found' });
    }

    res.json({
      jobId,
      status: job.status,
      stage: job.stage || 'queued',
      current_condition: job.current_condition || '',
      message: job.message || '',
      condition_packets: job.condition_packets || {}
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 4. Cancel API
app.post('/api/cancel/:jobId', (req, res) => {
  try {
    const { jobId } = req.params;
    
    if (jobs[jobId]) {
        jobs[jobId].isCancelled = true;
    }

    res.json({ success: true, message: 'Job marked for cancellation' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 5. Continue API
app.post('/api/continue/:jobId', (req, res) => {
  try {
    const { jobId } = req.params;
    
    if (jobs[jobId]) {
        jobs[jobId].captchaSolved = true;
    }

    res.json({ success: true, message: 'Job marked to continue' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 6. Health API
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ app: 'va-evidence-monolith', pid: process.pid, appRoot });
});

// Serve React Frontend Statically
app.use(express.static(path.join(__dirname, '../client/dist')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../client/dist/index.html'));
});

function probeHealth(port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(false);
        return;
      }

      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          finish(Boolean(data && data.app === 'va-evidence-monolith' && data.appRoot === appRoot));
        } catch (e) {
          finish(false);
        }
      });
      res.on('error', () => finish(false));
    });

    req.setTimeout(500, () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  });
}

function openBrowser(url) {
  return new Promise((resolve) => {
    if (process.env.OPEN_BROWSER === '1' && process.platform === 'darwin') {
      execFile('open', [url], () => resolve());
    } else {
      resolve();
    }
  });
}

async function findExistingInstance() {
  const ports = Array.from({ length: MAX_ATTEMPTS }, (_, i) => basePort + i);
  const results = await Promise.all(ports.map((p) => probeHealth(p)));
  const matchIndex = results.findIndex(Boolean);
  return matchIndex !== -1 ? ports[matchIndex] : null;
}

async function startServer() {
  if (process.env.OPEN_BROWSER === '1' || process.env.PORT_SCAN === '1') {
    const existingPort = await findExistingInstance();
    if (existingPort !== null) {
      const url = `http://localhost:${existingPort}`;
      console.log(`Reopened existing instance on ${url} — you can close this window.`);
      await openBrowser(url);
      process.exit(0);
    }
  }

  const server = http.createServer(app);
  let currentPort = basePort;
  let attempts = 1;

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempts < MAX_ATTEMPTS) {
      currentPort += 1;
      attempts += 1;
      server.listen(currentPort, '127.0.0.1');
      return;
    }
    console.error(`Failed to start server on port ${currentPort}:`, err);
    process.exit(1);
  });

  server.on('listening', () => {
    const actualPort = server.address().port;
    const url = `http://localhost:${actualPort}`;
    console.log(`🚀 VA Evidence Monolith running on port ${actualPort}`);
    console.log(`👉 Open ${url} in your browser`);
    openBrowser(url);
  });

  server.listen(currentPort, '127.0.0.1');
}

startServer();
