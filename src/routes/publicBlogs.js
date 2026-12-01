const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const { BlogCategory, Blog } = require('../models');

// 1. GET active categories for filter pills
router.get('/categories', async (req, res) => {
  try {
    const categories = await BlogCategory.findAll({
      where: { status: 'active' },
      order: [['sort_order', 'ASC'], ['id', 'ASC']],
    });

    // Also get counts of published blogs per category
    const counts = await Blog.findAll({
      attributes: ['categorySlug', [Blog.sequelize.fn('COUNT', Blog.sequelize.col('id')), 'count']],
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
      color: cat.color,
      count: countMap[cat.slug] || 0,
    }));

    res.json({ success: true, data });
  } catch (err) {
    console.error('Failed to get public blog categories:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch categories' });
  }
});

// 2. GET published blogs (with category filter and search)
router.get('/', async (req, res) => {
  try {
    const { category, search, page = 1, limit = 20 } = req.query;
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
    const { count, rows } = await Blog.findAndCountAll({
      where,
      order: [['published_at', 'DESC'], ['id', 'DESC']],
      limit: parseInt(limit, 10),
      offset,
      attributes: [
        'id', 'title', 'slug', 'categoryName', 'categorySlug',
        'shortDescription', 'thumbnailImage', 'author', 'readTime',
        'publishedAt', 'views'
      ]
    });

    res.json({
      success: true,
      data: rows,
      total: count,
      page: parseInt(page, 10),
      totalPages: Math.ceil(count / parseInt(limit, 10)),
    });
  } catch (err) {
    console.error('Failed to get public blogs:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch blogs' });
  }
});

// 3. GET single blog by slug or ID + Related Articles
router.get('/:slugOrId', async (req, res) => {
  try {
    const { slugOrId } = req.params;
    const isNum = /^\d+$/.test(slugOrId);
    const where = isNum
      ? { [Op.or]: [{ id: parseInt(slugOrId, 10) }, { slug: slugOrId }] }
      : { slug: slugOrId };

    const blog = await Blog.findOne({
      where: {
        ...where,
        status: 'published',
      }
    });

    if (!blog) {
      return res.status(404).json({ success: false, message: 'Article not found or not published' });
    }

    // Increment views in background
    blog.increment('views', { by: 1 }).catch(() => {});

    // Fetch up to 3 related articles from the same category or latest
    const relatedArticles = await Blog.findAll({
      where: {
        status: 'published',
        id: { [Op.ne]: blog.id },
        categorySlug: blog.categorySlug,
      },
      order: [['published_at', 'DESC']],
      limit: 3,
      attributes: ['id', 'title', 'slug', 'categoryName', 'thumbnailImage', 'publishedAt', 'readTime'],
    });

    // If less than 3, backfill with recent blogs
    let finalRelated = [...relatedArticles];
    if (finalRelated.length < 3) {
      const existingIds = [blog.id, ...finalRelated.map(r => r.id)];
      const more = await Blog.findAll({
        where: {
          status: 'published',
          id: { [Op.notIn]: existingIds },
        },
        order: [['published_at', 'DESC']],
        limit: 3 - finalRelated.length,
        attributes: ['id', 'title', 'slug', 'categoryName', 'thumbnailImage', 'publishedAt', 'readTime'],
      });
      finalRelated = finalRelated.concat(more);
    }

    res.json({
      success: true,
      data: blog,
      related: finalRelated,
    });
  } catch (err) {
    console.error('Failed to get public blog details:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch article details' });
  }
});

module.exports = router;
