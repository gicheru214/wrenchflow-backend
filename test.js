/**
 * Quick smoke test for the Gear Docket API
 * Run: node test.js
 */
const BASE = 'http://localhost:3099';

async function req(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${JSON.stringify(json)}`);
  return json;
}

async function main() {
  console.log('🔧 Gear Docket API Smoke Test\n');

  // Health
  const health = await req('GET', '/health');
  console.log('✓ Health:', health.status);

  // Lead capture (public)
  const lead = await req('POST', '/leads', {
    email: 'dave@millerauto.com',
    business_name: 'Miller Auto',
    work_type: 'shop',
    ab_variant: 'B',
  });
  console.log('✓ Lead captured, id:', lead.id);

  // Signup
  const signup = await req('POST', '/auth/signup', {
    email: 'owner@millerauto.com',
    business_name: 'Miller Auto Repair',
    work_type: 'shop',
  });
  console.log('✓ Signup:', signup.message);
  const magicToken = signup.dev_token;

  // Verify magic link → JWT
  const auth = await req('POST', '/auth/verify-magic', { token: magicToken });
  const jwt  = auth.token;
  console.log('✓ Auth: logged in as', auth.user.email, '| role:', auth.user.role);

  // Create customer
  const customer = await req('POST', '/customers', {
    first_name: 'Dave',
    last_name: 'Miller',
    email: 'dave@test.com',
    phone: '555-0101',
  }, jwt);
  console.log('✓ Customer created, id:', customer.id);

  // Add vehicle
  const vehicle = await req('POST', `/customers/${customer.id}/vehicles`, {
    year: 2019, make: 'Honda', model: 'Accord',
    license_plate: 'ABC123', mileage: 42000,
  }, jwt);
  console.log('✓ Vehicle added:', `${vehicle.year} ${vehicle.make} ${vehicle.model}`);

  // Add technician
  const tech = await req('POST', '/technicians', {
    name: 'Jake Torres', email: 'jake@millerauto.com', hourly_rate: 35,
  }, jwt);
  console.log('✓ Technician added:', tech.name);

  // Create work order
  const wo = await req('POST', '/work-orders', {
    customer_id: customer.id,
    vehicle_id: vehicle.id,
    technician_id: tech.id,
    title: 'Brake Service',
    customer_concern: 'Squeaking brakes',
    scheduled_at: new Date().toISOString(),
  }, jwt);
  console.log('✓ Work order created, id:', wo.id, '| status:', wo.status);

  // Add line items
  await req('POST', `/work-orders/${wo.id}/items`, {
    type: 'part', description: 'Brake pads (front)', quantity: 1, unit_price: 180, cost: 80,
  }, jwt);
  await req('POST', `/work-orders/${wo.id}/items`, {
    type: 'labor', description: 'Labor — 2.5 hrs', quantity: 2.5, unit_price: 150,
  }, jwt);
  console.log('✓ Line items added');

  // Clock in technician
  await req('POST', `/work-orders/${wo.id}/clock-in`, { technician_id: tech.id }, jwt);
  console.log('✓ Tech clocked in');

  // Update status to in_progress
  const woUpdated = await req('PATCH', `/work-orders/${wo.id}/status`, { status: 'in_progress' }, jwt);
  console.log('✓ Work order status:', woUpdated.status);

  // Create invoice from work order
  const invoice = await req('POST', '/invoices', {
    type: 'invoice',
    work_order_id: wo.id,
    customer_id: customer.id,
    items: [
      { description: 'Brake pads (front)', quantity: 1, unit_price: 180 },
      { description: 'Labor — 2.5 hrs',    quantity: 2.5, unit_price: 150 },
      { description: 'Brake fluid flush',   quantity: 1, unit_price: 85 },
    ],
    tax_rate: 8.5,
    due_date: new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0],
  }, jwt);
  console.log(`✓ Invoice created: ${invoice.number} | Total: $${invoice.total}`);

  // Send invoice (generates pay link)
  const sent = await req('POST', `/invoices/${invoice.id}/send`, {}, jwt);
  console.log('✓ Invoice sent. Pay URL:', sent.pay_url);

  // Record payment
  const paid = await req('POST', `/invoices/${invoice.id}/record-payment`, {
    amount: invoice.total, method: 'card',
  }, jwt);
  console.log('✓ Payment recorded. Status:', paid.status);

  // Add inventory part
  const part = await req('POST', '/inventory', {
    sku: 'BP-001', name: 'Brake Pads Front Universal', category: 'Brakes',
    quantity: 10, reorder_point: 3, cost: 80, price: 180, supplier: 'AutoParts Co',
  }, jwt);
  console.log('✓ Part added to inventory:', part.name, '| Qty:', part.quantity);

  // Dashboard
  const dash = await req('GET', '/reports/dashboard', null, jwt);
  console.log('✓ Dashboard | MTD Revenue: $' + dash.mtd_revenue + ' | Jobs Done: ' + dash.jobs_done_this_month);

  // Admin stats
  const stats = await req('GET', '/admin/stats', null, jwt);
  console.log('✓ Admin Stats | Customers:', stats.shop.total_customers, '| Leads:', stats.leads.total);

  // Appointment
  const appt = await req('POST', '/appointments', {
    customer_id: customer.id,
    vehicle_id: vehicle.id,
    technician_id: tech.id,
    title: 'Oil Change',
    scheduled_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    duration_minutes: 45,
  }, jwt);
  console.log('✓ Appointment scheduled:', appt.title, '| Status:', appt.status);

  console.log('\n✅ All tests passed! Gear Docket API is fully operational.\n');
}

main().catch(err => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});
