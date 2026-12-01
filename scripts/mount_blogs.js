const fs = require('fs');
let c = fs.readFileSync('c:/Users/Admin/thinktech/vetansutra-backend/index.js', 'utf8');
c = c.replace(/\r\n/g, '\n');

// remove public/blogs from bottom if present
c = c.replace("app.use('/public/blogs', require('./src/routes/publicBlogs'));\n", '');

// add public/blogs right after /auth
if (!c.includes("app.use('/public/blogs', require('./src/routes/publicBlogs'));")) {
  c = c.replace("app.use('/auth', authRoutes);", "app.use('/auth', authRoutes);\napp.use('/public/blogs', require('./src/routes/publicBlogs'));");
}

fs.writeFileSync('c:/Users/Admin/thinktech/vetansutra-backend/index.js', c, 'utf8');
console.log('Successfully positioned /public/blogs at the top with public routes!');
