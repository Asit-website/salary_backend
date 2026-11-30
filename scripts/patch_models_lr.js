const fs = require('fs');
const path = require('path');

// 1. LeaveRequest.js
const lrPath = path.join(__dirname, '../src/models/LeaveRequest.js');
let lr = fs.readFileSync(lrPath, 'utf8');
if (!lr.includes('attachment:')) {
  lr = lr.replace(
    "orgAccountId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true, field: 'org_account_id' },",
    "orgAccountId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true, field: 'org_account_id' },\n      attachment: { type: DataTypes.TEXT, allowNull: true, field: 'attachment' },"
  );
  fs.writeFileSync(lrPath, lr, 'utf8');
  console.log('LeaveRequest.js model updated');
}

// 2. models/index.js
const idxPath = path.join(__dirname, '../src/models/index.js');
let idx = fs.readFileSync(idxPath, 'utf8');
if (!idx.includes('leave_requests ADD COLUMN attachment')) {
  idx = idx.replace(
    "console.log('[DB FIX] Successfully added column accumulation to leave_template_categories');\n    } catch (e) {\n      // Ignore\n    }",
    "console.log('[DB FIX] Successfully added column accumulation to leave_template_categories');\n    } catch (e) {\n      // Ignore\n    }\n    try {\n      await sequelize.query(`ALTER TABLE leave_requests ADD COLUMN attachment TEXT NULL DEFAULT NULL`);\n      console.log('[DB FIX] Successfully added column attachment to leave_requests');\n    } catch (e) {\n      // Ignore\n    }"
  );
  fs.writeFileSync(idxPath, idx, 'utf8');
  console.log('models/index.js updated');
}
