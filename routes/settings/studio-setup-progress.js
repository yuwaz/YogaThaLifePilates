const express = require('express');
const { authenticateToken } = require('../../middleware/auth');
const { getStudioSetupProgress } = require('../../controllers/studioSetupProgressController');

const router = express.Router();

router.get('/', authenticateToken, getStudioSetupProgress);

module.exports = router;
