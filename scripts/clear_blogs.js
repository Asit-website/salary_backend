const { sequelize } = require('../src/models');

async function clear() {
  await sequelize.authenticate();
  console.log('Connected to DB');

  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0;');
  await sequelize.query('TRUNCATE TABLE blogs;');
  console.log('Truncated blogs table');
  await sequelize.query('TRUNCATE TABLE blog_categories;');
  console.log('Truncated blog_categories table');
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1;');

  const [bRows] = await sequelize.query('SELECT COUNT(*) as count FROM blogs;');
  const [cRows] = await sequelize.query('SELECT COUNT(*) as count FROM blog_categories;');
  console.log('Remaining blogs count:', bRows[0].count);
  console.log('Remaining categories count:', cRows[0].count);

  process.exit(0);
}

clear().catch(e => {
  console.error(e);
  process.exit(1);
});
