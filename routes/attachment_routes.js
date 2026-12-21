const express = require('express');
const multer = require('multer');
const crypto = require('crypto');

const router = express.Router();
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const ALLOWED_MIME = /^(image\/|text\/plain$|application\/(pdf|zip|octet-stream)$)/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.test(file.mimetype || '')) {
      const err = new Error('Unsupported file type.');
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

/**
 * POST /api/attachments
 * Uploads go through the server (service-role Supabase client when configured)
 * so anonymous clients cannot write directly to Storage.
 * Body: multipart/form-data with a single `file` field.
 * Response: { url, type, name, size }
 */
module.exports = (supabase) => {
  router.post('/', upload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'A file is required.' });
      }

      const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'attachments';
      const safeName = String(req.file.originalname || 'file')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(-120);
      const path = `${req.user.id}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safeName}`;

      const { error: uploadError } = await supabase.storage
        .from(bucket)
        .upload(path, req.file.buffer, {
          contentType: req.file.mimetype,
          cacheControl: '3600',
          upsert: false,
        });
      if (uploadError) throw uploadError;

      const { data } = supabase.storage.from(bucket).getPublicUrl(path);
      if (!data?.publicUrl) {
        return res.status(502).json({ message: 'Storage did not return a public URL.' });
      }

      return res.status(201).json({
        url: data.publicUrl,
        type: req.file.mimetype,
        name: safeName,
        size: req.file.size,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};

module.exports.upload = upload;
