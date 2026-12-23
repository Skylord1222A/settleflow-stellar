'use strict';
// Tenant-scoped settlement report routes (JSON + CSV).

const { buildCsv } = require('../report');
const { buildTenantReport, reconcileTenant } = require('../tenant');

async function handle(req, res, url, parts, ctx) {
  const { store, sendJson, tenantId } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/report.json') {
    // Deterministic recompute scoped to the authenticated tenant.
    await sendJson(res, 200, buildTenantReport(store, tenantId));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/report.csv') {
    const { invoices } = reconcileTenant(store, tenantId);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="settleflow-report.csv"',
    });
    res.end(buildCsv(invoices));
    return true;
  }

  return false;
}

module.exports = { handle };
