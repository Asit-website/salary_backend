const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const { VideoCategory, VideoTutorial } = require('../models');

// 1. GET active categories for filter pills on video-tutorials.html
router.get('/categories', async (req, res) => {
  try {
    const categories = await VideoCategory.findAll({
      where: { status: 'active' },
      order: [['sort_order', 'ASC'], ['id', 'ASC']],
    });

    const counts = await VideoTutorial.findAll({
      attributes: ['categorySlug', [VideoTutorial.sequelize.fn('COUNT', VideoTutorial.sequelize.col('id')), 'count']],
      where: { status: 'published' },
      group: ['categorySlug'],
      raw: true,
    });

    const countMap = {};
    counts.forEach(c => {
      countMap[c.categorySlug] = parseInt(c.count, 10);
    });

    const data = categories.map(cat => ({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      count: countMap[cat.slug] || 0,
    }));

    res.json({ success: true, data });
  } catch (err) {
    console.error('Failed to get public video categories:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch video categories' });
  }
});

// 2. GET published video tutorials (supports category, search, featured)
router.get('/', async (req, res) => {
  try {
    const { category, search, page = 1, limit = 30 } = req.query;
    const where = { status: 'published' };

    if (category && category !== 'all') {
      where.categorySlug = category;
    }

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
      attributes: [
        'id', 'title', 'slug', 'categoryName', 'categorySlug',
        'shortDescription', 'thumbnailImage', 'youtubeUrl', 'youtubeId',
        'duration', 'isFeatured', 'publishedAt', 'views'
      ]
    });

    // Also provide featured video separately if none was flagged or return the flagged one
    let featured = await VideoTutorial.findOne({
      where: { status: 'published', isFeatured: true },
      order: [['published_at', 'DESC']],
    });
    if (!featured) {
      featured = await VideoTutorial.findOne({
        where: { status: 'published' },
        order: [['published_at', 'DESC'], ['id', 'DESC']],
      });
    }

    res.json({
      success: true,
      data: rows,
      featured: featured || null,
      total: count,
      page: parseInt(page, 10),
      totalPages: Math.ceil(count / parseInt(limit, 10)),
    });
  } catch (err) {
    console.error('Failed to get public video tutorials:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch video tutorials' });
  }
});

// 3. GET single video tutorial by slug or ID + Related Tutorials
router.get('/:slugOrId', async (req, res) => {
  try {
    const { slugOrId } = req.params;
    const isNum = /^\d+$/.test(slugOrId);
    const where = isNum
      ? { [Op.or]: [{ id: parseInt(slugOrId, 10) }, { slug: slugOrId }] }
      : { slug: slugOrId };

    const video = await VideoTutorial.findOne({
      where: {
        ...where,
        status: 'published',
      }
    });

    if (!video) {
      return res.status(404).json({ success: false, message: 'Video tutorial not found or not published' });
    }

    video.increment('views', { by: 1 }).catch(() => {});

    const relatedSameCat = await VideoTutorial.findAll({
      where: {
        status: 'published',
        id: { [Op.ne]: video.id },
        categorySlug: video.categorySlug,
      },
      order: [['published_at', 'DESC']],
      limit: 3,
      attributes: ['id', 'title', 'slug', 'categoryName', 'thumbnailImage', 'youtubeId', 'duration', 'publishedAt'],
    });

    let finalRelated = [...relatedSameCat];
    if (finalRelated.length < 3) {
      const existingIds = [video.id, ...finalRelated.map(r => r.id)];
      const more = await VideoTutorial.findAll({
        where: {
          status: 'published',
          id: { [Op.notIn]: existingIds },
        },
        order: [['published_at', 'DESC']],
        limit: 3 - finalRelated.length,
        attributes: ['id', 'title', 'slug', 'categoryName', 'thumbnailImage', 'youtubeId', 'duration', 'publishedAt'],
      });
      finalRelated = finalRelated.concat(more);
    }

    let parsedChapters = [];
    if (video.chapters) {
      try {
        parsedChapters = JSON.parse(video.chapters);
      } catch (_) {}
    }

    res.json({
      success: true,
      data: {
        ...video.toJSON(),
        chapters: parsedChapters,
      },
      related: finalRelated,
    });
  } catch (err) {
    console.error('Failed to get public video tutorial details:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch video tutorial details' });
  }
});

module.exports = router;
