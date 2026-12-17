const { sequelize, Payment, Member, PaymentMethod } = require('../models');
const { withStudioWhere } = require('../middleware/tenantContext');
const { createSignedPayment, applyMemberDebtDelta } = require('../services/paymentBalanceService');

// One consistent balance rule: balance = net package charges − signed payments.
// Positive amount = payment (reduces debt); negative amount = refund (increases
// balance / consumes member credit). Zero is rejected. A refund may not exceed
// the member's available credit (the amount by which the balance is below zero).
function validateSignedAmount(amount) {
  if (amount === undefined || amount === null || isNaN(amount) || Number(amount) === 0) {
    return { error: 'Amount must be a non-zero number (negative for refunds)' };
  }
  return { value: Number(amount) };
}

// GET /settings/payments
exports.getPayments = async (req, res) => {
  try {
    console.log('GET /settings/payments hit');
    const payments = await Payment.findAll({
      where: withStudioWhere(req, {}),
      include: [
        { model: Member, attributes: ['id', 'name'] },
        { model: PaymentMethod, attributes: ['id', 'name'] }
      ]
    });
    res.json(payments);
  } catch (err) {
    console.error('Error in GET /settings/payments:', err);
    res.status(500).json({ message: err.message });
  }
};

// POST /settings/payments
exports.createPayment = async (req, res) => {
  try {
    console.log('POST /settings/payments hit');
    const { memberId, amount, paymentMethodId, date } = req.body;
    if (!memberId || amount === undefined || amount === null || !paymentMethodId || !date) {
      return res.status(400).json({ message: 'Missing required fields' });
    }
    const parsed = validateSignedAmount(amount);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }) });
    if (!member) return res.status(404).json({ message: 'Member not found' });
    const payment = await createSignedPayment(req, memberId, parsed.value, paymentMethodId, date);
    res.status(201).json(payment);
  } catch (err) {
    if (!err.status) console.error('Error in POST /settings/payments:', err);
    res.status(err.status || 500).json({ message: err.message });
  }
};

// PUT /settings/payments/:id
exports.updatePayment = async (req, res) => {
  try {
    console.log('PUT /settings/payments/:id hit');
    const { amount, paymentMethodId, date } = req.body;
    const updatedPayment = await sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
      const payment = await Payment.findOne({ where: withStudioWhere(req, { id: req.params.id }), transaction });
      if (!payment) throw Object.assign(new Error('Payment not found'), { status: 404 });
      const oldAmount = parseFloat(payment.amount);
      let newAmount = oldAmount;
      if (amount !== undefined) {
        const parsed = validateSignedAmount(amount);
        if (parsed.error) throw Object.assign(new Error(parsed.error), { status: 400 });
        newAmount = parsed.value;
      }
      if (paymentMethodId !== undefined) {
        const paymentMethod = await PaymentMethod.findOne({ where: withStudioWhere(req, { id: paymentMethodId }), transaction });
        if (!paymentMethod) throw Object.assign(new Error('Payment method not found'), { status: 404 });
      }
      const member = await Member.findOne({ where: withStudioWhere(req, { id: payment.memberId }), transaction });
      if (!member) throw Object.assign(new Error('Member not found'), { status: 404 });
      const nextDebt = parseFloat(member.totalDebt) - (newAmount - oldAmount);
      if (newAmount < oldAmount) {
        const creditBefore = Math.max(0, -parseFloat(member.totalDebt));
        const maxResultingCredit = creditBefore + Math.max(0, oldAmount);
        const resultingCredit = Math.max(0, -nextDebt);
        if (resultingCredit > maxResultingCredit) {
          throw Object.assign(new Error(`İade tutarı üyenin kredi bakiyesini aşamaz (kredi: ${creditBefore}).`), { status: 400 });
        }
      }

      const values = { amount: newAmount };
      if (paymentMethodId !== undefined) values.paymentMethodId = paymentMethodId;
      if (date !== undefined) values.date = date;
      const [updated] = await Payment.update(values, { where: withStudioWhere(req, { id: payment.id }), transaction });
      if (updated !== 1) throw new Error('Payment update failed');
      await applyMemberDebtDelta(req, member.id, oldAmount - newAmount, transaction);
      await payment.reload({ transaction });
      return payment;
    });
    res.json(updatedPayment);
  } catch (err) {
    if (!err.status) console.error('Error in PUT /settings/payments/:id:', err);
    res.status(err.status || 500).json({ message: err.message });
  }
};

// DELETE /settings/payments/:id
exports.deletePayment = async (req, res) => {
  try {
    console.log('DELETE /settings/payments/:id hit');
    await sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
      const payment = await Payment.findOne({ where: withStudioWhere(req, { id: req.params.id }), transaction });
      if (!payment) throw Object.assign(new Error('Payment not found'), { status: 404 });
      const member = await Member.findOne({ where: withStudioWhere(req, { id: payment.memberId }), transaction });
      if (!member) throw Object.assign(new Error('Member not found'), { status: 404 });
      const deleted = await Payment.destroy({ where: withStudioWhere(req, { id: payment.id }), transaction });
      if (deleted !== 1) throw new Error('Payment deletion failed');
      await applyMemberDebtDelta(req, member.id, parseFloat(payment.amount), transaction);
    });
    res.sendStatus(204);
  } catch (err) {
    if (!err.status) console.error('Error in DELETE /settings/payments/:id:', err);
    res.status(err.status || 500).json({ message: err.message });
  }
};
