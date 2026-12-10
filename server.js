/**
 * ACL Jobs API - Node.js / Express entry point.
 *
 * This server is a 1:1 functional replacement for the original PHP
 * backend. It listens on the same URL paths the frontend already uses
 * (including the `.php` suffixes), so no frontend changes are required.
 *
 * Run locally:   npm start
 * Run on Render: same `npm start` command (Render sets the PORT env var).
 */

require('dotenv').config();

const express = require('express');
const path = require('path');

const corsMiddleware = require('./config/cors');
const { testConnection } = require('./config/database');

const authRoutes = require('./routes/auth');
const usersRoutes = require('./routes/users');
const jobsRoutes = require('./routes/jobs');
const applicationsRoutes = require('./routes/applications');
const savedJobsRoutes = require('./routes/savedJobs');
const interviewsRoutes = require('./routes/interviews');
const notificationsRoutes = require('./routes/notifications');
const dashboardRoutes = require('./routes/dashboard');
const uploadsRoutes = require('./routes/uploads');
const adminRoutes = require('./routes/admin');

const app = express();

/**
 * Wrap an async route handler so any thrown error (most commonly a
 * Prisma "Can't reach database server" error) is converted to a
 * clean JSON response instead of crashing the process.
 */
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch((err) => {
const msg = (err && String(err)) || 'Internal server error';
    const isDbDown =
      /Can't reach database server|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|PrismaClientInitializationError|P1001|P1002|P1017/i.test(
        msg
      );
    if (isDbDown) {
      console.warn('[DB] Database temporarily unavailable:', msg);
      return res.status(503).json({
        success: false,
        message: 'Database temporarily unavailable. Please try again shortly.',
      });
    }
    console.error('[Route error]', msg);
    res
      .status(err.status || 500)
.json({ success: false, message: String(err) || 'Internal server error' });
  });
};

// Make asyncHandler available to every route module.
app.locals.asyncHandler = asyncHandler;

// --- Global middleware -----------------------------------------------------

app.use(corsMiddleware);

// JSON body parser with a generous limit (upload endpoint uses multer, not this).
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// NOTE: Uploaded files are now served by /api/uploads/files/* route in uploads.js
// with HMAC signature verification. The express.static middleware has been removed.

// --- Routes ----------------------------------------------------------------

app.get('/', (req, res) => {
  res.json({
    name: 'ASL Jobs API',
    version: '1.0.0',
    description: 'Node.js/Express backend for Advenware Career Link',
    endpoints: {
      auth: '/api/auth/',
      users: '/api/users/',
      jobs: '/api/jobs/',
      applications: '/api/applications/',
      saved_jobs: '/api/saved_jobs/',
      interviews: '/api/interviews/',
      notifications: '/api/notifications/',
      dashboard: '/api/dashboard/',
      uploads: '/api/uploads/',
    },
  });
});

app.get('/api', (req, res) => {
  res.json({
    name: 'ASL Jobs API',
    version: '1.0.0',
    description: 'REST API for Advenware Career Link',
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/jobs', jobsRoutes);
app.use('/api/applications', applicationsRoutes);
app.use('/api/saved_jobs', savedJobsRoutes);
app.use('/api/interviews', interviewsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/uploads', uploadsRoutes);
app.use('/api/admin', adminRoutes);

// 404 fallthrough
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint not found.' });
});

// Centralized error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res
    .status(err.status || 500)
    .json({ success: false, message: err.message || 'Internal server error' });
});

// --- Boot ------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || '5000', 10);
const HOST = process.env.HOST || '0.0.0.0';

/**
 * Validate required environment secrets at startup.
 * Fails fast if any required secret is missing, empty, or insecure.
 * Does not expose secret values in error messages or logs.
 */
function validateSecrets() {
  const jwtSecret = process.env.JWT_SECRET;
  const uploadSigningSecret = process.env.UPLOAD_SIGNING_SECRET;

  if (!jwtSecret || jwtSecret.trim() === '') {
    throw new Error('JWT_SECRET environment variable is required but not set');
  }
  if (!uploadSigningSecret || uploadSigningSecret.trim() === '') {
    throw new Error('UPLOAD_SIGNING_SECRET environment variable is required but not set');
  }
  if (jwtSecret === uploadSigningSecret) {
    throw new Error('UPLOAD_SIGNING_SECRET must be different from JWT_SECRET (key separation required)');
  }
  // Minimum length check for security (64+ chars recommended for base64-encoded secrets)
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters long');
  }
  if (uploadSigningSecret.length < 32) {
    throw new Error('UPLOAD_SIGNING_SECRET must be at least 32 characters long');
  }
}

// Safety net: prevent the process from crashing if an async route
// somehow throws an unhandled error. Errors are logged and the server
// keeps running so the frontend can show a friendly "try again" message.
process.on('unhandledRejection', (reason) => {
  const msg = (reason && reason.message) || String(reason);
  console.warn('[unhandledRejection]', msg);
});
process.on('uncaughtException', (err) => {
  console.warn('[uncaughtException]', (err && err.message) || err);
});

async function start() {
  // Validate required secrets before starting the server
  validateSecrets();

  const ok = await testConnection();
  if (!ok) {
    console.warn(
      "⚠  Could not reach PostgreSQL. The server is still starting — requests that touch the DB will return a friendly 'Database temporarily unavailable' response until PostgreSQL is reachable."
    );
  } else {
    console.log('✅ Database connection OK.');
  }

  app.listen(PORT, HOST, () => {
    console.log(`🚀 ACL Jobs API listening on http://${HOST}:${PORT}`);
    console.log(
      `   Database: ${process.env.DATABASE_URL ? 'configured via DATABASE_URL' : 'NOT CONFIGURED'}`
    );
  });
}

// Start the server only when run directly (not when imported as a module).
// Handle startup failures explicitly: log a safe message (no secret values)
// and terminate with a non-zero exit code so orchestrators detect the failure.
if (require.main === module) {
  start().catch((err) => {
    const msg = (err && err.message) || String(err);
    console.error('Failed to start server:', msg);
    process.exit(1);
  });
}

module.exports = app;
