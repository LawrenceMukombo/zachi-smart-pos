'use strict';

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const auth = require('../middleware/auth');
const authorize = require('../middleware/rbac');
const messaging = require('../services/messaging');

const IS_PROD = process.env.NODE_ENV === 'production';

const outboundMsgLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user && req.user.user_id ? `msg:${req.user.user_id}` : req.ip),
    message: { error: 'Too many outbound messages. Please wait a few minutes.' },
});

router.use(auth);

router.get('/status', async (_req, res) => {
    try {
        const s = await messaging.getStatus();
        res.json(s);
    } catch (e) {
        console.error('[messaging] status error:', e.message);
        res.status(500).json({ error: 'status_failed', ...(IS_PROD ? {} : { message: e.message }) });
    }
});

router.post('/sms', authorize('director', 'manager', 'cashier'), outboundMsgLimiter, async (req, res) => {
    try {
        const { to, body, subject, meta } = req.body || {};
        if (!to || !body) return res.status(400).json({ error: 'missing_fields', required: ['to', 'body'] });
        const r = await messaging.sendSms({ to, body, subject, meta });
        if (!r.ok) return res.status(502).json({ error: 'send_failed', detail: r });
        res.json({ ok: true, channel: 'sms' });
    } catch (e) {
        console.error('[messaging] sms error:', e.message);
        res.status(500).json({ error: 'unhandled', ...(IS_PROD ? {} : { message: e.message }) });
    }
});

router.post('/whatsapp', authorize('director', 'manager', 'cashier'), outboundMsgLimiter, async (req, res) => {
    try {
        const { to, body, subject, meta } = req.body || {};
        if (!to || !body) return res.status(400).json({ error: 'missing_fields', required: ['to', 'body'] });
        const r = await messaging.sendWhatsapp({ to, body, subject, meta });
        if (!r.ok) return res.status(502).json({ error: 'send_failed', detail: r });
        res.json({ ok: true, channel: 'whatsapp' });
    } catch (e) {
        console.error('[messaging] whatsapp error:', e.message);
        res.status(500).json({ error: 'unhandled', ...(IS_PROD ? {} : { message: e.message }) });
    }
});

router.post('/bulk', authorize('director'), outboundMsgLimiter, async (req, res) => {
    try {
        const { channel, recipients, subject, body, meta } = req.body || {};
        if (!channel || !['sms', 'whatsapp'].includes(channel)) {
            return res.status(400).json({ error: 'invalid_channel' });
        }
        if (!Array.isArray(recipients) || recipients.length === 0) {
            return res.status(400).json({ error: 'no_recipients' });
        }
        if (!body) return res.status(400).json({ error: 'missing_body' });
        const results = await messaging.sendBulk(channel, recipients, { subject, body, meta });
        const okCount = results.filter((r) => r.ok).length;
        res.json({ ok: true, total: results.length, sent: okCount, failed: results.length - okCount, results });
    } catch (e) {
        console.error('[messaging] bulk error:', e.message);
        res.status(500).json({ error: 'unhandled', ...(IS_PROD ? {} : { message: e.message }) });
    }
});

module.exports = router;
