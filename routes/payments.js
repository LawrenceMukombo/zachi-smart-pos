const express = require('express');
const router = express.Router();
const PaymentController = require('../controllers/paymentController');
const authenticateToken = require('../middleware/auth');
const authorize = require('../middleware/rbac');
const auditLog = require('../middleware/audit');
const idempotency = require('../middleware/idempotency');

router.use(authenticateToken);

router.get('/', PaymentController.getAllMethods);
router.post('/', authorize('director'), idempotency(), auditLog('CREATE_PAYMENT_METHOD', 'payment_methods'), PaymentController.createMethod);
router.put('/:id', authorize('director'), idempotency(), auditLog('UPDATE_PAYMENT_METHOD', 'payment_methods'), PaymentController.updateMethod);
router.delete('/:id', authorize('director'), idempotency(), auditLog('DELETE_PAYMENT_METHOD', 'payment_methods'), PaymentController.deleteMethod);

module.exports = router;
