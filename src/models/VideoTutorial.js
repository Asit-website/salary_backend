const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const VideoTutorial = sequelize.define('VideoTutorial', {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    categoryId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: 'category_id',
    },
    categoryName: {
      type: DataTypes.STRING(100),
      allowNull: false,
      field: 'category_name',
    },
    categorySlug: {
      type: DataTypes.STRING(100),
      allowNull: false,
      field: 'category_slug',
    },
    title: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    slug: {
      type: DataTypes.STRING(255),
      allowNull: false,
      unique: true,
    },
    shortDescription: {
      type: DataTypes.TEXT,
      allowNull: true,
      field: 'short_description',
    },
    thumbnailImage: {
      type: DataTypes.STRING(500),
      allowNull: true,
      field: 'thumbnail_image',
    },
    youtubeUrl: {
      type: DataTypes.STRING(500),
      allowNull: false,
      field: 'youtube_url',
    },
    youtubeId: {
      type: DataTypes.STRING(50),
      allowNull: true,
      field: 'youtube_id',
    },
    duration: {
      type: DataTypes.STRING(50),
      defaultValue: '5:00',
    },
    aboutContent: {
      type: DataTypes.TEXT('long'),
      allowNull: true,
      field: 'about_content',
    },
    chapters: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    isFeatured: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
      field: 'is_featured',
    },
    status: {
      type: DataTypes.ENUM('published', 'draft'),
      defaultValue: 'published',
    },
    views: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
    publishedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      field: 'published_at',
    },
    createdAt: {
      type: DataTypes.DATE,
      field: 'created_at',
    },
    updatedAt: {
      type: DataTypes.DATE,
      field: 'updated_at',
    },
  }, {
    tableName: 'video_tutorials',
    timestamps: true,
    underscored: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  });

  return VideoTutorial;
};
