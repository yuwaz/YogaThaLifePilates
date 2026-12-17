const express = require('express');
const { authenticateToken, requireStudioOwner } = require('../../middleware/auth');
const {
  getManagementStatus,
  updateManagementStatus,
} = require('../../controllers/subscriptionController');

const router = express.Router();

router.use(authenticateToken);

router.get('/', getManagementStatus);
router.patch('/', requireStudioOwner, updateManagementStatus);

module.exports = router;