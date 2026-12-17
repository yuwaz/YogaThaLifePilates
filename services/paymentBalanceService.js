const { sequelize, Payment, Member, PaymentMethod } = require('../models');
const { withStudioWhere, getAuthenticatedStudioId } = require('../middleware/tenantContext');

async function applyMemberDebtDelta(req, memberId, delta, transaction) {
  const [updated] = await Member.update(
    { totalDebt: sequelize.literal(`COALESCE("totalDebt", 0) + ${sequelize.escape(delta)}`) },
    { where: withStudioWhere(req, { id: memberId }), transaction }
  );
  if (updated !== 1) throw new Error('Member not found');
}

async function createSignedPayment(req, memberId, amount, paymentMethodId, date) {
  const studioId = getAuthenticatedStudioId(req);
  return sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
    const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }), transaction });
    if (!member) throw Object.assign(new Error('Member not found'), { status: 404 });
    const method = await PaymentMethod.findOne({ where: withStudioWhere(req, { id: paymentMethodId }), transaction });
    if (!method) throw Object.assign(new Error('Payment method not found'), { status: 404 });
    if (amount < 0) {
      const credit = Math.max(0, -Number(member.totalDebt));
      if (credit <= 0) {
        throw Object.assign(new Error('Üyenin iade edilebilecek kredi bakiyesi yok.'), { status: 400 });
      }
      if (Math.abs(amount) > credit) {
        throw Object.assign(new Error(`İade tutarı üyenin kredi bakiyesini aşamaz (kredi: ${credit}).`), { status: 400 });
      }
    }

    const payment = await Payment.create({ memberId, amount, paymentMethodId, date, studioId }, { transaction });
    const [updated] = await Member.update(
      { totalDebt: sequelize.literal(`COALESCE("totalDebt", 0) - ${sequelize.escape(amount)}`) },
      { where: withStudioWhere(req, { id: member.id }), transaction }
    );
    if (updated !== 1) throw new Error('Member not found');
    return payment;
  });
}

module.exports = { createSignedPayment, applyMemberDebtDelta };
