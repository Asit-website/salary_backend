const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('TicketAssignee', {
    ticketId: {
        type: DataTypes.BIGINT.UNSIGNED,
        primaryKey: true,
        field: 'ticket_id',
    },
    userId: {
        type: DataTypes.BIGINT.UNSIGNED,
        primaryKey: true,
        field: 'user_id',
    },
}, {
    tableName: 'ticket_assignees',
    timestamps: false,
    indexes: [{ fields: ['user_id'] }],
});
