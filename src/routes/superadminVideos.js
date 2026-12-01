const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { Op } = require('sequelize');
const { VideoCategory, VideoTutorial } = require('../models');
const { authRequired } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');

const videosUploadDir = path.join(__dirname, '..', '..', 'uploads', 'videos');
if (!fs.existsSync(videosUploadDir)) {
  fs.mkdirSync(videosUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, videosUploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueName = `video-thumb-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files (jpg, jpeg, png, webp, gif, svg) are allowed!'));
    }
  }
});

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Extracts a YouTube 11-char video ID from any YouTube URL, short link, embed link, or iframe HTML.
 */
function extractYouTubeId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  // If iframe code was pasted, extract src attribute first
  const srcMatch = raw.match(/src=["']([^"']+)["']/i);
  const url = srcMatch ? srcMatch[1] : raw;

  // Raw 11-char ID
  if (/^[a-zA-Z0-9_-]{11}$/.test(url)) {
    return url;
  }

  const patterns = [
    /(?:youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/,
    /(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/v\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/live\/)([a-zA-Z0-9_-]{11})/,
  ];

  for (const regex of patterns) {
    const m = url.match(regex);
    if (m && m[1]) return m[1];
  }
  return null;
}

function normalizeChapters(rawChapters) {
  if (!rawChapters) return null;
  let arr = rawChapters;
  if (typeof rawChapters === 'string') {
    try {
      arr = JSON.parse(rawChapters);
    } catch (_) {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;

  const cleaned = arr
    .filter(ch => ch && ch.title && String(ch.title).trim())
    .map(ch => {
      const timeStr = String(ch.time || '00:00').trim();
      let secs = Number(ch.seconds);
      if (Number.isNaN(secs) || ch.seconds === undefined || ch.seconds === '') {
        const parts = timeStr.split(':').map(n => parseInt(n, 10) || 0);
        if (parts.length === 3) secs = parts[0] * 3600 + parts[1] * 60 + parts[2];
        else if (parts.length === 2) secs = parts[0] * 60 + parts[1];
        else secs = parts[0] || 0;
      }
      return {
        title: String(ch.title).trim(),
        time: timeStr,
        seconds: Math.max(0, secs),
      };
    });

  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

// -------------------------------------------------------------
// 1. VIDEO CATEGORIES CRUD
// -------------------------------------------------------------

router.get('/video-categories', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const categories = await VideoCategory.findAll({
      order: [['sort_order', 'ASC'], ['id', 'DESC']],
    });

    const videoCounts = await VideoTutorial.findAll({
      attributes: ['categoryId', [VideoTutorial.sequelize.fn('COUNT', VideoTutorial.sequelize.col('id')), 'videoCount']],
      group: ['categoryId'],
      raw: true,
    });

    const countMap = {};
    videoCounts.forEach(c => {
      countMap[c.categoryId] = parseInt(c.videoCount, 10);
    });

    const data = categories.map(cat => ({
      ...cat.toJSON(),
      videoCount: countMap[cat.id] || 0,
    }));

    res.json({ success: true, data });
  } catch (err) {
    console.error('Failed to list video categories:', err);
    res.status(500).json({ success: false, message: 'Failed to list categories', error: err.message });
  }
});

router.post('/video-categories', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { name, slug, description, status, sortOrder } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }

    const finalSlug = slugify(slug || name);
    const existing = await VideoCategory.findOne({ where: { slug: finalSlug } });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Category with this name/slug already exists' });
    }

    const category = await VideoCategory.create({
      name: name.trim(),
      slug: finalSlug,
      description: description ? description.trim() : null,
      status: status || 'active',
      sortOrder: sortOrder ? parseInt(sortOrder, 10) : 0,
    });

    res.json({ success: true, message: 'Video category created successfully', data: category });
  } catch (err) {
    console.error('Failed to create video category:', err);
    res.status(500).json({ success: false, message: 'Failed to create category', error: err.message });
  }
});

router.put('/video-categories/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, slug, description, status, sortOrder } = req.body;

    const category = await VideoCategory.findByPk(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    if (name && name.trim()) {
      category.name = name.trim();
      const newSlug = slugify(slug || name);
      const existing = await VideoCategory.findOne({ where: { slug: newSlug, id: { [Op.ne]: id } } });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Another category with this name already exists' });
      }
      category.slug = newSlug;
    }

    if (description !== undefined) category.description = description ? description.trim() : null;
    if (status) category.status = status;
    if (sortOrder !== undefined) category.sortOrder = parseInt(sortOrder, 10) || 0;

    await category.save();

    await VideoTutorial.update(
      { categoryName: category.name, categorySlug: category.slug },
      { where: { categoryId: category.id } }
    );

    res.json({ success: true, message: 'Video category updated successfully', data: category });
  } catch (err) {
    console.error('Failed to update video category:', err);
    res.status(500).json({ success: false, message: 'Failed to update category', error: err.message });
  }
});

router.delete('/video-categories/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const category = await VideoCategory.findByPk(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const videosUsingCount = await VideoTutorial.count({ where: { categoryId: id } });
    if (videosUsingCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete category: ${videosUsingCount} video(s) are currently assigned to this category. Please reassign or delete them first.`,
      });
    }

    await category.destroy();
    res.json({ success: true, message: 'Video category deleted successfully' });
  } catch (err) {
    console.error('Failed to delete video category:', err);
    res.status(500).json({ success: false, message: 'Failed to delete category', error: err.message });
  }
});

// -------------------------------------------------------------
// 2. VIDEO TUTORIALS CRUD
// -------------------------------------------------------------

router.get('/videos', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { search, categoryId, status, page = 1, limit = 50 } = req.query;
    const where = {};

    if (status) where.status = status;
    if (categoryId) where.categoryId = categoryId;

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      where[Op.or] = [
        { title: { [Op.like]: q } },
        { shortDescription: { [Op.like]: q } },
        { categoryName: { [Op.like]: q } },
      ];
    }

    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const { count, rows } = await VideoTutorial.findAndCountAll({
      where,
      order: [['is_featured', 'DESC'], ['published_at', 'DESC'], ['id', 'DESC']],
      limit: parseInt(limit, 10),
      offset,
    });

    res.json({
      success: true,
      data: rows,
      total: count,
      page: parseInt(page, 10),
      totalPages: Math.ceil(count / parseInt(limit, 10)),
    });
  } catch (err) {
    console.error('Failed to list video tutorials:', err);
    res.status(500).json({ success: false, message: 'Failed to list video tutorials', error: err.message });
  }
});

router.get('/videos/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const video = await VideoTutorial.findByPk(req.params.id);
    if (!video) {
      return res.status(404).json({ success: false, message: 'Video tutorial not found' });
    }
    res.json({ success: true, data: video });
  } catch (err) {
    console.error('Failed to get video tutorial:', err);
    res.status(500).json({ success: false, message: 'Failed to get video tutorial', error: err.message });
  }
});

router.post('/videos', authRequired, requireRole(['superadmin', 'superadmin_staff']), upload.fields([
  { name: 'thumbnail_image', maxCount: 1 }
]), async (req, res) => {
  try {
    const {
      categoryId,
      title,
      slug,
      shortDescription,
      youtubeUrl,
      duration,
      aboutContent,
      chapters,
      isFeatured,
      status,
      thumbnailImage: existingThumbnailUrl
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Video title is required' });
    }
    if (!categoryId) {
      return res.status(400).json({ success: false, message: 'Category selection is required' });
    }
    if (!youtubeUrl || !youtubeUrl.trim()) {
      return res.status(400).json({ success: false, message: 'YouTube video URL or embed link is required' });
    }

    const youtubeId = extractYouTubeId(youtubeUrl);
    if (!youtubeId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid YouTube link. Please enter a valid YouTube URL (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...)'
      });
    }

    const category = await VideoCategory.findByPk(categoryId);
    if (!category) {
      return res.status(400).json({ success: false, message: 'Selected category does not exist' });
    }

    let finalSlug = slugify(slug || title);
    if (!finalSlug) finalSlug = `video-${Date.now()}`;

    let uniqueSlug = finalSlug;
    let counter = 1;
    while (await VideoTutorial.findOne({ where: { slug: uniqueSlug } })) {
      uniqueSlug = `${finalSlug}-${counter}`;
      counter++;
    }

    let thumbnailPath = existingThumbnailUrl || null;
    if (req.files && req.files.thumbnail_image && req.files.thumbnail_image[0]) {
      thumbnailPath = `/uploads/videos/${req.files.thumbnail_image[0].filename}`;
    } else if (!thumbnailPath && youtubeId) {
      thumbnailPath = `https://img.youtube.com/vi/${youtubeId}/hqdefault.jpg`;
    }

    const featuredBool = isFeatured === true || isFeatured === 'true' || isFeatured === '1' || isFeatured === 1;
    if (featuredBool) {
      await VideoTutorial.update({ isFeatured: false }, { where: { isFeatured: true } });
    }

    const video = await VideoTutorial.create({
      categoryId: category.id,
      categoryName: category.name,
      categorySlug: category.slug,
      title: title.trim(),
      slug: uniqueSlug,
      shortDescription: shortDescription ? shortDescription.trim() : '',
      thumbnailImage: thumbnailPath,
      youtubeUrl: youtubeUrl.trim(),
      youtubeId,
      duration: duration && duration.trim() ? duration.trim() : '5:00',
      aboutContent: aboutContent || '',
      chapters: normalizeChapters(chapters),
      isFeatured: featuredBool,
      status: status || 'published',
      publishedAt: status === 'published' ? new Date() : null,
    });

    res.json({ success: true, message: 'Video tutorial created successfully', data: video });
  } catch (err) {
    console.error('Failed to create video tutorial:', err);
    res.status(500).json({ success: false, message: 'Failed to create video tutorial', error: err.message });
  }
});

router.put('/videos/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), upload.fields([
  { name: 'thumbnail_image', maxCount: 1 }
]), async (req, res) => {
  try {
    const { id } = req.params;
    const video = await VideoTutorial.findByPk(id);
    if (!video) {
      return res.status(404).json({ success: false, message: 'Video tutorial not found' });
    }

    const {
      categoryId,
      title,
      slug,
      shortDescription,
      youtubeUrl,
      duration,
      aboutContent,
      chapters,
      isFeatured,
      status,
      thumbnailImage: existingThumbnailUrl
    } = req.body;

    if (categoryId) {
      const category = await VideoCategory.findByPk(categoryId);
      if (!category) {
        return res.status(400).json({ success: false, message: 'Selected category does not exist' });
      }
      video.categoryId = category.id;
      video.categoryName = category.name;
      video.categorySlug = category.slug;
    }

    if (title && title.trim()) video.title = title.trim();

    if (slug) {
      const finalSlug = slugify(slug);
      const existing = await VideoTutorial.findOne({ where: { slug: finalSlug, id: { [Op.ne]: id } } });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Another video tutorial with this slug already exists' });
      }
      video.slug = finalSlug;
    }

    if (youtubeUrl !== undefined) {
      const youtubeId = extractYouTubeId(youtubeUrl);
      if (!youtubeId) {
        return res.status(400).json({ success: false, message: 'Invalid YouTube URL or embed code' });
      }
      video.youtubeUrl = youtubeUrl.trim();
      video.youtubeId = youtubeId;
    }

    if (shortDescription !== undefined) video.shortDescription = shortDescription ? shortDescription.trim() : '';
    if (duration !== undefined) video.duration = duration && duration.trim() ? duration.trim() : '5:00';
    if (aboutContent !== undefined) video.aboutContent = aboutContent;
    if (chapters !== undefined) video.chapters = normalizeChapters(chapters);

    if (isFeatured !== undefined) {
      const featuredBool = isFeatured === true || isFeatured === 'true' || isFeatured === '1' || isFeatured === 1;
      if (featuredBool) {
        await VideoTutorial.update({ isFeatured: false }, { where: { isFeatured: true, id: { [Op.ne]: id } } });
      }
      video.isFeatured = featuredBool;
    }

    if (status) {
      if (video.status !== 'published' && status === 'published' && !video.publishedAt) {
        video.publishedAt = new Date();
      }
      video.status = status;
    }

    if (req.files && req.files.thumbnail_image && req.files.thumbnail_image[0]) {
      video.thumbnailImage = `/uploads/videos/${req.files.thumbnail_image[0].filename}`;
    } else if (existingThumbnailUrl !== undefined) {
      video.thumbnailImage = existingThumbnailUrl || (video.youtubeId ? `https://img.youtube.com/vi/${video.youtubeId}/hqdefault.jpg` : null);
    }

    await video.save();
    res.json({ success: true, message: 'Video tutorial updated successfully', data: video });
  } catch (err) {
    console.error('Failed to update video tutorial:', err);
    res.status(500).json({ success: false, message: 'Failed to update video tutorial', error: err.message });
  }
});

router.delete('/videos/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const video = await VideoTutorial.findByPk(req.params.id);
    if (!video) {
      return res.status(404).json({ success: false, message: 'Video tutorial not found' });
    }
    await video.destroy();
    res.json({ success: true, message: 'Video tutorial deleted successfully' });
  } catch (err) {
    console.error('Failed to delete video tutorial:', err);
    res.status(500).json({ success: false, message: 'Failed to delete video tutorial', error: err.message });
  }
});

module.exports = router;
