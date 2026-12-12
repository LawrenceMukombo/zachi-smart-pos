/**
 * Zachi Smart-POS — Purchase Order Controller
 * PO lifecycle: Draft → Submitted → Partial/Received
 * GRN: Record goods received against POs
 */
const pool = require('../db/pool');

// Helpers
async function generatePONumber() {
    const today = new Date().toLocaleDateString('en-CA').replace(/-/g, '');
    const result = await pool.query("SELECT COUNT(*) AS count FROM purchase_orders WHERE po_number LIKE $1", [`PO-${today}-%`]);
    return `PO-${today}-${String(parseInt(result.rows[0].count) + 1).padStart(3, '0')}`;
}

async function generateGRNNumber() {
    const today = new Date().toLocaleDateString('en-CA').replace(/-/g, '');
    const result = await pool.query("SELECT COUNT(*) AS count FROM goods_received WHERE grn_number LIKE $1", [`GRN-${today}-%`]);
    return `GRN-${today}-${String(parseInt(result.rows[0].count) + 1).padStart(3, '0')}`;
}

/** GET /api/purchases — List POs */
async function listPOs(req, res) {
    try {
        const { status } = req.query;
        let query = `SELECT po.*, s.company_name AS supplier_name FROM purchase_orders po JOIN suppliers s ON po.supplier_id = s.supplier_id WHERE 1=1`;
        const params = [];
        if (status) { params.push(status); query += ` AND po.status = $${params.length}`; }
        query += ' ORDER BY po.created_at DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error('List POs error:', err);
        res.status(500).json({ error: 'Server error.' });
    }
}

/** GET /api/purchases/:id — Get PO detail with items */
async function getPO(req, res) {
    try {
        const po = await pool.query(`SELECT po.*, s.company_name AS supplier_name FROM purchase_orders po JOIN suppliers s ON po.supplier_id = s.supplier_id WHERE po.po_id = $1`, [req.params.id]);
        if (po.rows.length === 0) return res.status(404).json({ error: 'PO not found.' });

        const items = await pool.query(`SELECT pi.*, p.name AS product_name, p.barcode FROM po_items pi JOIN products p ON pi.product_id = p.product_id WHERE pi.po_id = $1`, [req.params.id]);

        const grns = await pool.query('SELECT * FROM goods_received WHERE po_id = $1 ORDER BY received_date DESC', [req.params.id]);

        res.json({ ...po.rows[0], items: items.rows, grns: grns.rows });
    } catch (err) {
        console.error('Get PO error:', err);
        res.status(500).json({ error: 'Server error.' });
    }
}

/** POST /api/purchases — Create PO */
async function createPO(req, res) {
    const client = await pool.connect();
    try {
        const { supplier_id, items, notes, expected_date } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Purchase order items are required.' });
        }
        const po_number = await generatePONumber();

        await client.query('BEGIN');

        let subtotal = 0;
        const po = await client.query(`
            INSERT INTO purchase_orders (po_number, supplier_id, notes, expected_date, created_by)
            VALUES ($1,$2,$3,$4,$5) RETURNING *
        `, [po_number, supplier_id, notes, expected_date, req.user.user_id]);

        for (const item of items) {
            const lineTotal = item.quantity * item.unit_cost;
            subtotal += lineTotal;
            await client.query(`
                INSERT INTO po_items (po_id, product_id, quantity_ordered, unit_cost, line_total, notes)
                VALUES ($1,$2,$3,$4,$5,$6)
            `, [po.rows[0].po_id, item.product_id, item.quantity, item.unit_cost, lineTotal, item.notes || null]);
        }

        const taxAmount = subtotal * 0.16; // Zambian VAT
        await client.query('UPDATE purchase_orders SET subtotal=$1, tax_amount=$2, total_amount=$3 WHERE po_id=$4',
            [subtotal, taxAmount, subtotal + taxAmount, po.rows[0].po_id]);

        await client.query('COMMIT');
        res.status(201).json({ ...po.rows[0], subtotal, tax_amount: taxAmount, total_amount: subtotal + taxAmount });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Create PO error:', err);
        res.status(500).json({ error: 'Server error.' });
    } finally {
        client.release();
    }
}

/** POST /api/purchases/:id/receive — Record goods received (GRN) */
async function receiveGoods(req, res) {
    const client = await pool.connect();
    try {
        const { items, notes } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Received items are required.' });
        }

        await client.query('BEGIN');

        const po = await client.query('SELECT * FROM purchase_orders WHERE po_id = $1 FOR UPDATE', [req.params.id]);
        if (po.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'PO not found.' });
        }

        const grn_number = await generateGRNNumber();

        const grn = await client.query(`
            INSERT INTO goods_received (grn_number, po_id, supplier_id, received_by, notes)
            VALUES ($1,$2,$3,$4,$5) RETURNING *
        `, [grn_number, req.params.id, po.rows[0].supplier_id, req.user.user_id, notes]);

        for (const item of items) {
            await client.query(`
                INSERT INTO grn_items (grn_id, product_id, po_item_id, quantity_received, quantity_rejected, rejection_reason, unit_cost)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
            `, [grn.rows[0].grn_id, item.product_id, item.po_item_id, item.quantity_received, item.quantity_rejected || 0, item.rejection_reason || null, item.unit_cost]);

            // Update PO item received quantity
            await client.query('UPDATE po_items SET quantity_received = quantity_received + $1 WHERE item_id = $2', [item.quantity_received, item.po_item_id]);

            // Update product stock
            const balance = await client.query(
                'UPDATE products SET stock_quantity = stock_quantity + $1, updated_at = NOW() WHERE product_id = $2 RETURNING stock_quantity',
                [item.quantity_received, item.product_id]
            );

            // Record inventory movement
            await client.query(`
                INSERT INTO inventory_movements (product_id, movement_type, quantity, reference_type, reference_id, balance_after, performed_by)
                VALUES ($1, 'GRN', $2, 'grn', $3, $4, $5)
            `, [item.product_id, item.quantity_received, grn.rows[0].grn_id, balance.rows[0]?.stock_quantity ?? 0, req.user.user_id]);
        }

        // Check if PO is fully received
        const remainingItems = await client.query('SELECT COUNT(*) AS count FROM po_items WHERE po_id = $1 AND quantity_received < quantity_ordered', [req.params.id]);
        const newStatus = parseInt(remainingItems.rows[0].count, 10) === 0 ? 'Received' : 'Partial';
        await client.query('UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE po_id = $2', [newStatus, req.params.id]);

        await client.query('COMMIT');
        res.status(201).json(grn.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Receive goods error:', err);
        res.status(500).json({ error: 'Server error.' });
    } finally {
        client.release();
    }
}

/** PUT /api/purchases/:id — Update PO (Draft only) */
async function updatePO(req, res) {
    const client = await pool.connect();
    try {
        const { supplier_id, items, notes, expected_date } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Purchase order items are required.' });
        }

        await client.query('BEGIN');

        const po = await client.query('SELECT * FROM purchase_orders WHERE po_id = $1 FOR UPDATE', [req.params.id]);
        if (po.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'PO not found.' });
        }
        if (po.rows[0].status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Cannot edit a PO that is not in Draft status.' });
        }

        // Update PO details
        await client.query(`
            UPDATE purchase_orders SET supplier_id=$1, notes=$2, expected_date=$3, updated_at=NOW()
            WHERE po_id=$4
        `, [supplier_id, notes, expected_date, req.params.id]);

        // Replace items
        await client.query('DELETE FROM po_items WHERE po_id = $1', [req.params.id]);

        let subtotal = 0;
        for (const item of items) {
            const lineTotal = item.quantity * item.unit_cost;
            subtotal += lineTotal;
            await client.query(`
                INSERT INTO po_items (po_id, product_id, quantity_ordered, unit_cost, line_total, notes)
                VALUES ($1,$2,$3,$4,$5,$6)
            `, [req.params.id, item.product_id, item.quantity, item.unit_cost, lineTotal, item.notes || null]);
        }

        const taxAmount = subtotal * 0.16;
        await client.query('UPDATE purchase_orders SET subtotal=$1, tax_amount=$2, total_amount=$3 WHERE po_id=$4',
            [subtotal, taxAmount, subtotal + taxAmount, req.params.id]);

        const updated = await client.query('SELECT * FROM purchase_orders WHERE po_id = $1', [req.params.id]);
        await client.query('COMMIT');
        res.json(updated.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Update PO error:', err);
        res.status(500).json({ error: 'Server error.' });
    } finally {
        client.release();
    }
}

/** DELETE /api/purchases/:id — Delete PO (Draft only) */
async function deletePO(req, res) {
    try {
        const po = await pool.query('SELECT * FROM purchase_orders WHERE po_id = $1', [req.params.id]);
        if (po.rows.length === 0) return res.status(404).json({ error: 'PO not found.' });
        if (po.rows[0].status !== 'Draft') return res.status(400).json({ error: 'Cannot delete a PO that is not in Draft status.' });

        // po_items has ON DELETE CASCADE in migration 004, so deleting
        // the parent PO removes its items in the same statement.
        await pool.query('DELETE FROM purchase_orders WHERE po_id = $1', [req.params.id]);

        res.json({ message: 'PO deleted successfully.' });
    } catch (err) {
        if (err.code === '23503') {
            // FK violation — surface a 409 so the UI can show a useful message
            // instead of a generic 500.
            console.error('Delete PO error (FK violation):', err);
            res.status(409).json({
                error: 'Could not delete PO. Ensure no related records exist.',
            });
            return;
        }
        console.error('Delete PO error:', err);
        res.status(500).json({ error: 'Server error.' });
    }
}

module.exports = { listPOs, getPO, createPO, receiveGoods, updatePO, deletePO };
