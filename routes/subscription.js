const express = require('express');
const { authenticateToken, requireStudioOwner } = require('../middleware/auth');
const {
	getStatus,
	getCatalog,
	createApplePurchaseIntent,
	createGooglePlayPurchaseIntent,
	verifyGooglePlayPurchase,
	verifyApplePurchase,
	restoreAppleSubscription,
	restoreGooglePlaySubscription,
} = require('../controllers/subscriptionController');
const {
	handleAppleServerNotification,
} = require('../controllers/appleNotificationController');
const {
	handleGooglePlayRtdnNotification,
} = require('../controllers/googlePlayRtdnController');

const router = express.Router();

router.get('/status', authenticateToken, getStatus);
router.get('/catalog', authenticateToken, getCatalog);
router.post('/apple/purchase-intent', authenticateToken, requireStudioOwner, createApplePurchaseIntent);
router.post('/google-play/purchase-intent', authenticateToken, requireStudioOwner, createGooglePlayPurchaseIntent);
router.post('/google-play/verify-purchase', authenticateToken, requireStudioOwner, verifyGooglePlayPurchase);
router.post('/apple/verify-purchase', authenticateToken, requireStudioOwner, verifyApplePurchase);
router.post('/apple/restore', authenticateToken, requireStudioOwner, restoreAppleSubscription);
router.post('/google-play/restore', authenticateToken, requireStudioOwner, restoreGooglePlaySubscription);
router.post('/apple/notifications', handleAppleServerNotification);
router.post('/google-play/notifications', handleGooglePlayRtdnNotification);

module.exports = router;