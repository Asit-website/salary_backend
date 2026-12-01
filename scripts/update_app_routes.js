const fs = require('fs');
let c = fs.readFileSync('c:/Users/Admin/thinktech/vetansutra-frontend-app/src/App.js', 'utf8');
c = c.replace(/\r\n/g, '\n');

// 1. Add imports
const importTarget = "import SuperadminZkteco from './components/SuperadminZkteco';";
const importReplacement = "import SuperadminZkteco from './components/SuperadminZkteco';\nimport SuperadminBlogCategories from './components/SuperadminBlogCategories';\nimport SuperadminBlogs from './components/SuperadminBlogs';";

if (c.includes(importTarget)) {
  c = c.replace(importTarget, importReplacement);
} else {
  console.log('import target not found');
}

// 2. Add routes
const routeTarget = `<Route path="/superadmin/zkteco" element={<PrivateRoute allowedRoles={['superadmin', 'superadmin_staff']}><SuperadminZkteco /></PrivateRoute>} />`;
const routeReplacement = `<Route path="/superadmin/zkteco" element={<PrivateRoute allowedRoles={['superadmin', 'superadmin_staff']}><SuperadminZkteco /></PrivateRoute>} />
      <Route path="/superadmin/blogs/categories" element={<PrivateRoute allowedRoles={['superadmin', 'superadmin_staff']}><SuperadminBlogCategories /></PrivateRoute>} />
      <Route path="/superadmin/blogs" element={<PrivateRoute allowedRoles={['superadmin', 'superadmin_staff']}><SuperadminBlogs /></PrivateRoute>} />`;

if (c.includes(routeTarget)) {
  c = c.replace(routeTarget, routeReplacement);
} else {
  console.log('route target not found');
}

fs.writeFileSync('c:/Users/Admin/thinktech/vetansutra-frontend-app/src/App.js', c, 'utf8');
console.log('App.js updated successfully with Blog routes!');
