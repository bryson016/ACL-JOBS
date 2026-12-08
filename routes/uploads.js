/**
 * Uploads route. Uses Prisma ORM to update profile rows.
 *
 * POST /api/uploads/upload?type=profile_photo|cv
 * Accepts multipart/form-data with a "file" field. Stores the file under
 * uploads/{type}/ and updates the user's profile row.
 *
 * GET /api/uploads/sign?path=/api/uploads/files/cv/filename.pdf&expires=300
 * Returns a time-limited signed URL for secure document access.
 *
 * GET /api/uploads/files/{type}/{filename}?sig=...&exp=...
 * Serves files only when a valid, unexpired signature is provided.
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { sendSuccess, sendError } = require('../config/functions');
const { requireAuth } = require('../config/auth');
const { prisma } = require('../config/database');

const router = express.Router();

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const ALLOWED_DOC_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const UPLOAD_BASE_DIR = path.resolve(__dirname, '..', 'uploads');
const UPLOAD_BASE_URL = '/api/uploads/files';

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
});

/**
 * Get the signing secret from environment.
 * Must be set in Render environment variables (UPLOAD_SIGNING_SECRET).
 * No fallback to JWT_SECRET - key separation is required.
 */
function getSigningSecret() {
  const secret = process.env.UPLOAD_SIGNING_SECRET;
  if (!secret) {
    throw new Error('UPLOAD_SIGNING_SECRET environment variable is required');
  }
  return secret;
}

/**
 * Generate an HMAC-SHA256 signature for a given path and expiry.
 * @param {string} path - The file path (e.g., '/api/uploads/files/cv/123_....pdf')
 * @param {number} expiresAt - Unix timestamp (seconds) when the signature expires
 * @returns {string} Base64url-encoded signature
 */
function generateSignature(path, expiresAt) {
  const secret = getSigningSecret();
  const payload = `${path}.${expiresAt}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return signature;
}

/**
 * Verify an HMAC-SHA256 signature.
 * @param {string} path - The file path
 * @param {number} expiresAt - Unix timestamp (seconds)
 * @param {string} signature - Base64url-encoded signature to verify
 * @returns {boolean} True if valid and not expired
 */
function verifySignature(path, expiresAt, signature) {
  if (!signature) return false;
  const expected = generateSignature(path, expiresAt);
  // Constant-time comparison
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Extract user_id from a filename.
 * Filename format: {user_id}_{timestamp}_{random}.{ext}
 * @param {string} filename
 * @returns {number|null}
 */
function extractUserIdFromFilename(filename) {
  const match = filename.match(/^(\d+)_/);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * POST /api/uploads/upload?type=...
 */
router.post(['/upload', '/upload.php'], upload.single('file'), async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;

  if (!req.file) {
    return sendError(res, 'No file was uploaded.', 400);
  }

  const fileType = (req.query.type || req.body.type || 'profile_photo').toString();
  const allowedTypes =
    fileType === 'cv' ? ALLOWED_DOC_TYPES : ALLOWED_IMAGE_TYPES;

  if (!allowedTypes.includes(req.file.mimetype)) {
    return sendError(
      res,
      `Invalid file type. Allowed types: ${allowedTypes.join(', ')}`,
      422
    );
  }
  if (req.file.size > MAX_FILE_SIZE) {
    return sendError(
      res,
      `File is too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB.`,
      422
    );
  }

  try {
    const uploadDir = path.join(UPLOAD_BASE_DIR, fileType);
    await fs.promises.mkdir(uploadDir, { recursive: true });

    const ext = path.extname(req.file.originalname || '') || guessExt(req.file.mimetype);
    const filename = `${user.user_id}_${Date.now()}_${crypto
      .randomBytes(4)
      .toString('hex')}${ext}`;
    const filePath = path.join(UPLOAD_BASE_DIR, fileType, filename);
    await fs.promises.writeFile(filePath, req.file.buffer);

    const fileUrl = `${UPLOAD_BASE_URL}/${fileType}/${filename}`;

    if (fileType === 'profile_photo') {
      await prisma.profiles.upsert({
        where: { user_id: Number(user.user_id) },
        update: { profile_photo: fileUrl },
        create: {
          user_id: Number(user.user_id),
          full_name: '',
          profile_photo: fileUrl,
        },
      });
    } else if (fileType === 'cv') {
      await prisma.profiles.upsert({
        where: { user_id: Number(user.user_id) },
        update: { cv_url: fileUrl },
        create: {
          user_id: Number(user.user_id),
          full_name: '',
          cv_url: fileUrl,
        },
      });
    }

    return sendSuccess(
      res,
      {
        url: fileUrl,
        filename,
        size: req.file.size,
        type: req.file.mimetype,
      },
      'File uploaded successfully'
    );
  } catch (err) {
    console.error('File upload failed:', err.message);
    return sendError(res, 'An error occurred while uploading the file.', 500);
  }
});

/**
 * GET /api/uploads/sign?path=/api/uploads/files/cv/filename.pdf&expires=300
 *
 * Generates a time-limited signed URL for secure document access.
 * - Authenticated users can only sign paths for their own files (verified via database).
 * - Admins can sign any path.
 * - Default expiry: 5 minutes (300 seconds). Max: 1 hour (3600 seconds).
 * - Rate limited: 20 requests per minute per user.
 */
const signRateLimit = new Map(); // userId -> { count, windowStart }

function checkRateLimit(userId) {
  const now = Date.now();
  const windowMs = 60 * 1000; // 1 minute
  const maxRequests = 20;

  const record = signRateLimit.get(userId);
  if (!record || now - record.windowStart > windowMs) {
    signRateLimit.set(userId, { count: 1, windowStart: now });
    return true;
  }
  if (record.count >= maxRequests) {
    return false;
  }
  record.count++;
  return true;
}

router.get('/sign', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;

  // Rate limiting
  if (!checkRateLimit(user.user_id)) {
    return sendError(res, 'Rate limit exceeded. Try again later.', 429);
  }

  try {
    const rawPath = String(req.query.path || '').trim();
    const expiresParam = req.query.expires;

    if (!rawPath) {
      return sendError(res, 'Missing required "path" query parameter.', 400);
    }

    // Validate path format: must start with /api/uploads/files/
    if (!rawPath.startsWith('/api/uploads/files/')) {
      return sendError(res, 'Invalid path. Must start with /api/uploads/files/', 400);
    }

    // Parse expiry (seconds from now)
    const now = Math.floor(Date.now() / 1000);
    const maxExpiry = 3600; // 1 hour max
    const defaultExpiry = 300; // 5 minutes default
    let expiresIn = defaultExpiry;
    if (expiresParam !== undefined) {
      const parsed = parseInt(expiresParam, 10);
      if (isNaN(parsed) || parsed < 1 || parsed > maxExpiry) {
        return sendError(res, `Invalid "expires" value. Must be 1-${maxExpiry} seconds.`, 400);
      }
      expiresIn = parsed;
    }
    const expiresAt = now + expiresIn;

    // Extract filename from path for database lookup
    // Path format: /api/uploads/files/{type}/{filename}
    const pathParts = rawPath.split('/');
    if (pathParts.length < 5) {
      return sendError(res, 'Invalid path format.', 400);
    }
    const filename = pathParts[pathParts.length - 1];
    const fileType = pathParts[pathParts.length - 2]; // 'profile_photo' or 'cv'

    // Authorization: verify ownership via database, not filename
    // Admins can sign any path
    if (user.role !== 'admin') {
      const profile = await prisma.profiles.findUnique({
        where: { user_id: user.user_id },
        select: { profile_photo: true, cv_url: true },
      });

      if (!profile) {
        return sendError(res, 'Profile not found.', 404);
      }

      let authorized = false;

      // Check profile photo / CV - exact canonical URL match
      const expectedUrl = `${UPLOAD_BASE_URL}/${fileType}/${filename}`;
      const userFileUrl = fileType === 'profile_photo' ? profile.profile_photo : profile.cv_url;
      if (userFileUrl && userFileUrl === expectedUrl) {
        authorized = true;
      }

      // Check application CVs (user's own applications) - exact canonical URL match
      if (!authorized && fileType === 'cv') {
        const application = await prisma.applications.findFirst({
          where: {
            user_id: user.user_id,
            cv_url: expectedUrl,
          },
          select: { id: true },
        });
        if (application) {
          authorized = true;
        }
      }

      if (!authorized) {
        return sendError(res, 'You are not authorized to access this document.', 403);
      }
    }

    // Generate signature
    const signature = generateSignature(rawPath, expiresAt);
    const signedUrl = `${rawPath}?sig=${encodeURIComponent(signature)}&exp=${expiresAt}`;

    return sendSuccess(res, { signedUrl, expiresAt }, 'Signed URL generated');
  } catch (err) {
    console.error('Sign URL generation failed:', err.message);
    return sendError(res, 'Failed to generate signed URL.', 500);
  }
});

/**
 * Middleware to verify signed URL for file serving.
 * Attaches verified file path to req.verifiedFilePath if valid.
 */
function verifySignedUrl(req, res, next) {
  const sig = req.query.sig;
  const exp = req.query.exp;

  if (!sig || !exp) {
    return sendError(res, 'Missing signature or expiry. Access denied.', 403);
  }

  const expiresAt = parseInt(exp, 10);
  if (isNaN(expiresAt)) {
    return sendError(res, 'Invalid expiry parameter.', 403);
  }

  const now = Math.floor(Date.now() / 1000);
  if (expiresAt < now) {
    return sendError(res, 'Signature has expired.', 403);
  }

  // Reconstruct the path without query parameters
  // Use req.originalUrl to get the full path including mount prefix, then strip query params
  const pathOnly = req.originalUrl.split('?')[0]; // e.g., /api/uploads/files/cv/filename.pdf

  if (!verifySignature(pathOnly, expiresAt, sig)) {
    return sendError(res, 'Invalid signature. Access denied.', 403);
  }

  // Signature valid - continue to static file handler
  next();
}

/**
 * Serve uploaded files with signature verification.
 * This replaces the express.static middleware in server.js.
 * Mounted at /api/uploads/files in server.js
 */
router.get('/files/*', verifySignedUrl, (req, res) => {
  // Extract the file path after /files/ (router is mounted at /api/uploads)
  // req.path will be like '/files/cv/filename.pdf'
  const filePath = req.path.replace(/^\/files\//, '');
  const fullPath = path.join(UPLOAD_BASE_DIR, filePath);

  // Security: prevent directory traversal using path.relative()
  const resolvedBase = path.resolve(UPLOAD_BASE_DIR);
  const resolvedFile = path.resolve(fullPath);
  const relative = path.relative(resolvedBase, resolvedFile);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return sendError(res, 'Invalid file path.', 403);
  }

  // Check file exists
  if (!fs.existsSync(resolvedFile)) {
    return sendError(res, 'File not found.', 404);
  }

  // Determine content type based on extension
  const ext = path.extname(resolvedFile).toLowerCase();
  let contentType = 'application/octet-stream';
  if (['.jpg', '.jpeg'].includes(ext)) contentType = 'image/jpeg';
  else if (ext === '.png') contentType = 'image/png';
  else if (ext === '.gif') contentType = 'image/gif';
  else if (ext === '.webp') contentType = 'image/webp';
  else if (ext === '.pdf') contentType = 'application/pdf';
  else if (ext === '.doc') contentType = 'application/msword';
  else if (ext === '.docx') contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=300'); // 5 min cache for signed URLs
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Stream the file
  const fileStream = fs.createReadStream(resolvedFile);
  fileStream.on('error', () => {
    if (!res.headersSent) sendError(res, 'Error reading file.', 500);
  });
  fileStream.pipe(res);
});

function guessExt(mime) {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/png') return '.png';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'application/pdf') return '.pdf';
  if (mime === 'application/msword') return '.doc';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return '.docx';
  }
  return '';
}

module.exports = router;
