const express = require('express');
const { authenticateToken, requireStudioOwner } = require('../../middleware/auth');
const {
  getStudioOnboarding,
  updateStudioOnboarding,
} = require('../../controllers/studioOnboardingController');

const router = express.Router();

router.use(authenticateToken);
router.get('/', getStudioOnboarding);
router.patch('/', requireStudioOwner, updateStudioOnboarding);

module.exports = router;
