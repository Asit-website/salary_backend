const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { Op } = require('sequelize');
const { BlogCategory, Blog } = require('../models');
const { authRequired } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');

// Configure disk storage for blog images
const blogsUploadDir = path.join(__dirname, '..', '..', 'uploads', 'blogs');
if (!fs.existsSync(blogsUploadDir)) {
  fs.mkdirSync(blogsUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, blogsUploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const prefix = file.fieldname === 'thumbnail_image' ? 'thumb' : (file.fieldname === 'detail_image' ? 'detail' : 'editor');
    const uniqueName = `${prefix}-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB limit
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

// -------------------------------------------------------------
// 1. BLOG CATEGORIES CRUD
// -------------------------------------------------------------

// List categories with blog count
router.get('/blog-categories', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const categories = await BlogCategory.findAll({
      order: [['sort_order', 'ASC'], ['id', 'DESC']],
    });

    const categoryCounts = await Blog.findAll({
      attributes: ['categoryId', [Blog.sequelize.fn('COUNT', Blog.sequelize.col('id')), 'blogCount']],
      group: ['categoryId'],
      raw: true,
    });

    const countMap = {};
    categoryCounts.forEach(c => {
      countMap[c.categoryId] = parseInt(c.blogCount, 10);
    });

    const data = categories.map(cat => ({
      ...cat.toJSON(),
      blogCount: countMap[cat.id] || 0,
    }));

    res.json({ success: true, data });
  } catch (err) {
    console.error('Failed to list blog categories:', err);
    res.status(500).json({ success: false, message: 'Failed to list categories', error: err.message });
  }
});

// Create category
router.post('/blog-categories', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { name, slug, description, color, status, sortOrder } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }

    const finalSlug = slugify(slug || name);
    const existing = await BlogCategory.findOne({ where: { slug: finalSlug } });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Category with this slug already exists' });
    }

    const category = await BlogCategory.create({
      name: name.trim(),
      slug: finalSlug,
      description: description ? description.trim() : null,
      color: color || 'blue',
      status: status || 'active',
      sortOrder: sortOrder ? parseInt(sortOrder, 10) : 0,
    });

    res.json({ success: true, message: 'Category created successfully', data: category });
  } catch (err) {
    console.error('Failed to create blog category:', err);
    res.status(500).json({ success: false, message: 'Failed to create category', error: err.message });
  }
});

// Update category
router.put('/blog-categories/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, slug, description, color, status, sortOrder } = req.body;

    const category = await BlogCategory.findByPk(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    if (name) category.name = name.trim();
    if (slug) {
      const finalSlug = slugify(slug);
      const existing = await BlogCategory.findOne({ where: { slug: finalSlug, id: { [Op.ne]: id } } });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Another category with this slug already exists' });
      }
      category.slug = finalSlug;
    }
    if (description !== undefined) category.description = description ? description.trim() : null;
    if (color) category.color = color;
    if (status) category.status = status;
    if (sortOrder !== undefined) category.sortOrder = parseInt(sortOrder, 10);

    await category.save();

    // Also update denormalized categoryName and categorySlug in blogs
    if (name || slug) {
      await Blog.update(
        { categoryName: category.name, categorySlug: category.slug },
        { where: { categoryId: category.id } }
      );
    }

    res.json({ success: true, message: 'Category updated successfully', data: category });
  } catch (err) {
    console.error('Failed to update blog category:', err);
    res.status(500).json({ success: false, message: 'Failed to update category', error: err.message });
  }
});

// Delete category
router.delete('/blog-categories/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const category = await BlogCategory.findByPk(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const blogsUsingCount = await Blog.count({ where: { categoryId: id } });
    if (blogsUsingCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete category: ${blogsUsingCount} blog(s) are currently assigned to this category. Please reassign or delete them first.`,
      });
    }

    await category.destroy();
    res.json({ success: true, message: 'Category deleted successfully' });
  } catch (err) {
    console.error('Failed to delete blog category:', err);
    res.status(500).json({ success: false, message: 'Failed to delete category', error: err.message });
  }
});

// -------------------------------------------------------------
// 2. BLOG POSTS CRUD
// -------------------------------------------------------------

// List blogs with search and filters
router.get('/blogs', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { search, categoryId, status, page = 1, limit = 50 } = req.query;
    const where = {};

    if (status) {
      where.status = status;
    }

    if (categoryId) {
      where.categoryId = categoryId;
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      where[Op.or] = [
        { title: { [Op.like]: q } },
        { shortDescription: { [Op.like]: q } },
        { categoryName: { [Op.like]: q } },
        { author: { [Op.like]: q } },
      ];
    }

    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const { count, rows } = await Blog.findAndCountAll({
      where,
      order: [['published_at', 'DESC'], ['id', 'DESC']],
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
    console.error('Failed to list blogs:', err);
    res.status(500).json({ success: false, message: 'Failed to list blogs', error: err.message });
  }
});

// Get single blog
router.get('/blogs/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const blog = await Blog.findByPk(id);
    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog not found' });
    }
    res.json({ success: true, data: blog });
  } catch (err) {
    console.error('Failed to get blog:', err);
    res.status(500).json({ success: false, message: 'Failed to get blog', error: err.message });
  }
});

// Create blog with dual image upload
router.post('/blogs', authRequired, requireRole(['superadmin', 'superadmin_staff']), upload.fields([
  { name: 'thumbnail_image', maxCount: 1 },
  { name: 'detail_image', maxCount: 1 }
]), async (req, res) => {
  try {
    const {
      categoryId,
      title,
      slug,
      shortDescription,
      content,
      author,
      readTime,
      status,
      thumbnailImage: existingThumbnailUrl,
      detailImage: existingDetailUrl
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Blog title is required' });
    }

    if (!categoryId) {
      return res.status(400).json({ success: false, message: 'Category selection is required' });
    }

    const category = await BlogCategory.findByPk(categoryId);
    if (!category) {
      return res.status(400).json({ success: false, message: 'Selected category does not exist' });
    }

    if (!content || !content.trim()) {
      return res.status(400).json({ success: false, message: 'Article content cannot be empty' });
    }

    let finalSlug = slugify(slug || title);
    if (!finalSlug) finalSlug = `blog-${Date.now()}`;

    // Ensure unique slug
    let uniqueSlug = finalSlug;
    let counter = 1;
    while (await Blog.findOne({ where: { slug: uniqueSlug } })) {
      uniqueSlug = `${finalSlug}-${counter}`;
      counter++;
    }

    // Determine thumbnail image path
    let thumbnailPath = existingThumbnailUrl || null;
    if (req.files && req.files.thumbnail_image && req.files.thumbnail_image[0]) {
      thumbnailPath = `/uploads/blogs/${req.files.thumbnail_image[0].filename}`;
    }

    // Determine detail image path
    let detailPath = existingDetailUrl || null;
    if (req.files && req.files.detail_image && req.files.detail_image[0]) {
      detailPath = `/uploads/blogs/${req.files.detail_image[0].filename}`;
    }

    // Auto compute read time if not provided
    let finalReadTime = readTime && readTime.trim() ? readTime.trim() : '5 min read';
    if (!readTime || !readTime.trim()) {
      const wordCount = content.replace(/<[^>]+>/g, '').split(/\s+/).filter(Boolean).length;
      const minutes = Math.max(1, Math.round(wordCount / 200));
      finalReadTime = `${minutes} min read`;
    }

    const blog = await Blog.create({
      categoryId: category.id,
      categoryName: category.name,
      categorySlug: category.slug,
      title: title.trim(),
      slug: uniqueSlug,
      shortDescription: shortDescription ? shortDescription.trim() : '',
      thumbnailImage: thumbnailPath,
      detailImage: detailPath,
      content,
      author: author && author.trim() ? author.trim() : 'Team Vetansutra',
      readTime: finalReadTime,
      status: status || 'published',
      publishedAt: status === 'published' ? new Date() : null,
    });

    res.json({ success: true, message: 'Blog created successfully', data: blog });
  } catch (err) {
    console.error('Failed to create blog:', err);
    res.status(500).json({ success: false, message: 'Failed to create blog', error: err.message });
  }
});

// Update blog with dual image upload
router.put('/blogs/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), upload.fields([
  { name: 'thumbnail_image', maxCount: 1 },
  { name: 'detail_image', maxCount: 1 }
]), async (req, res) => {
  try {
    const { id } = req.params;
    const blog = await Blog.findByPk(id);
    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog not found' });
    }

    const {
      categoryId,
      title,
      slug,
      shortDescription,
      content,
      author,
      readTime,
      status,
      thumbnailImage: existingThumbnailUrl,
      detailImage: existingDetailUrl
    } = req.body;

    if (categoryId) {
      const category = await BlogCategory.findByPk(categoryId);
      if (!category) {
        return res.status(400).json({ success: false, message: 'Selected category does not exist' });
      }
      blog.categoryId = category.id;
      blog.categoryName = category.name;
      blog.categorySlug = category.slug;
    }

    if (title && title.trim()) blog.title = title.trim();

    if (slug) {
      const finalSlug = slugify(slug);
      const existing = await Blog.findOne({ where: { slug: finalSlug, id: { [Op.ne]: id } } });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Another blog with this slug already exists' });
      }
      blog.slug = finalSlug;
    }

    if (shortDescription !== undefined) blog.shortDescription = shortDescription ? shortDescription.trim() : '';
    if (content !== undefined) blog.content = content;
    if (author) blog.author = author.trim();
    if (readTime) blog.readTime = readTime.trim();

    if (status) {
      if (blog.status !== 'published' && status === 'published' && !blog.publishedAt) {
        blog.publishedAt = new Date();
      }
      blog.status = status;
    }

    // Update thumbnail if new file provided
    if (req.files && req.files.thumbnail_image && req.files.thumbnail_image[0]) {
      blog.thumbnailImage = `/uploads/blogs/${req.files.thumbnail_image[0].filename}`;
    } else if (existingThumbnailUrl !== undefined) {
      blog.thumbnailImage = existingThumbnailUrl || null;
    }

    // Update detail image if new file provided
    if (req.files && req.files.detail_image && req.files.detail_image[0]) {
      blog.detailImage = `/uploads/blogs/${req.files.detail_image[0].filename}`;
    } else if (existingDetailUrl !== undefined) {
      blog.detailImage = existingDetailUrl || null;
    }

    await blog.save();
    res.json({ success: true, message: 'Blog updated successfully', data: blog });
  } catch (err) {
    console.error('Failed to update blog:', err);
    res.status(500).json({ success: false, message: 'Failed to update blog', error: err.message });
  }
});

// Delete blog
router.delete('/blogs/:id', authRequired, requireRole(['superadmin', 'superadmin_staff']), async (req, res) => {
  try {
    const { id } = req.params;
    const blog = await Blog.findByPk(id);
    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog not found' });
    }

    await blog.destroy();
    res.json({ success: true, message: 'Blog deleted successfully' });
  } catch (err) {
    console.error('Failed to delete blog:', err);
    res.status(500).json({ success: false, message: 'Failed to delete blog', error: err.message });
  }
});

// Upload inline image inside rich-text editor
router.post('/blogs/upload-editor-image', authRequired, requireRole(['superadmin', 'superadmin_staff']), upload.single('image'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No image file uploaded' });
    }
    const imageUrl = `/uploads/blogs/${req.file.filename}`;
    res.json({ success: true, url: imageUrl });
  } catch (err) {
    console.error('Failed to upload editor image:', err);
    res.status(500).json({ success: false, message: 'Failed to upload editor image', error: err.message });
  }
});

module.exports = router;
