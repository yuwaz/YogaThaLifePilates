const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const Attendance = sequelize.define('Attendance', {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    memberId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    salonId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    date: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    kind: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'completed',
      validate: { isIn: [['completed', 'no_show']] },
    },
    noShowLocalDate: {
      type: DataTypes.STRING(10),
      allowNull: false,
      defaultValue: '',
    },
    reservationId: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    instructorId: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    studioId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 1,
      references: {
        model: 'Studios',
        key: 'id',
      },
    },
  }, {
    indexes: [{
      name: 'attendances_no_show_member_date_unique',
      unique: true,
      fields: ['studioId', 'memberId', 'noShowLocalDate'],
      where: { kind: 'no_show' },
    }],
  });
  return Attendance;
};