const { sequelize } = require('./models');

async function ensureAttendanceKindColumns() {
  const [columns] = await sequelize.query("PRAGMA table_info('Attendances')");
  if (!columns.length) return;
  if (!columns.some((column) => column.name === 'kind')) {
    await sequelize.query("ALTER TABLE Attendances ADD COLUMN kind VARCHAR(255) NOT NULL DEFAULT 'completed'");
  }
  if (!columns.some((column) => column.name === 'noShowLocalDate')) {
    await sequelize.query("ALTER TABLE Attendances ADD COLUMN noShowLocalDate VARCHAR(10) NOT NULL DEFAULT ''");
  }
  await sequelize.query("CREATE UNIQUE INDEX IF NOT EXISTS attendances_no_show_member_date_unique ON Attendances (studioId, memberId, noShowLocalDate) WHERE kind = 'no_show'");
}

module.exports = ensureAttendanceKindColumns;
