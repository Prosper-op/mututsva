import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';

const roles = ['System Administrator', 'Company Manager', 'Station Manager', 'Supervisor', 'Cashier', 'Fuel Attendant', 'Accountant'];
const permissions = {
  sale: ['Company Manager', 'Station Manager', 'Cashier'],
  delivery: ['Company Manager', 'Station Manager', 'Supervisor'],
  approveDelivery: ['Company Manager', 'Station Manager'],
  measurement: ['Company Manager', 'Station Manager', 'Supervisor'],
  adjustment: ['Company Manager', 'Station Manager', 'Supervisor'],
  approveAdjustment: ['Company Manager', 'Station Manager'],
  shiftOpen: ['Company Manager', 'Station Manager', 'Supervisor'],
  shiftClose: ['Company Manager', 'Station Manager', 'Supervisor'],
  shiftReview: ['Company Manager', 'Station Manager'],
  expense: ['Company Manager', 'Station Manager', 'Accountant'],
  configure: ['Company Manager', 'Station Manager'],
  user: ['System Administrator', 'Company Manager'],
  saleReversal: ['Company Manager', 'Station Manager', 'Supervisor', 'Cashier'],
  approveSaleReversal: ['Company Manager', 'Station Manager']
};
const collections = ['fuel', 'suppliers', 'purchaseOrders', 'deliveries', 'measurements', 'sales', 'customers', 'repayments', 'stockLedger', 'saleReversals', 'shifts', 'expenses', 'adjustments', 'employees', 'pumps', 'audit'];
const defaultFuel = [
  { id: 'petrol', name: 'Petrol', price: 1.48, stock: 0, capacity: 20000, color: '#4b966b' },
  { id: 'diesel', name: 'Diesel', price: 1.52, stock: 0, capacity: 15000, color: '#d1a04a' },
  { id: 'blend', name: 'Blend', price: 1.42, stock: 0, capacity: 8000, color: '#7398a0' }
];
let adminClient;
let publicClient;

function clients() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const publicKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !serviceKey || !publicKey) throw new Error('Supabase server configuration is incomplete.');
  adminClient ||= createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  publicClient ||= createClient(url, publicKey, { auth: { autoRefreshToken: false, persistSession: false } });
  return { admin: adminClient, public: publicClient };
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function text(value, label, max = 180) {
  const result = String(value ?? '').trim();
  if (!result || result.length > max) fail(400, `${label} is required (up to ${max} characters).`);
  return result;
}

function number(value, label, { min = 0, max = 1e9 } = {}) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < min || result > max) fail(400, `${label} must be between ${min} and ${max}.`);
  return result;
}

function id(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
}

function dateToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: process.env.STATION_TIME_ZONE || 'Africa/Johannesburg' }).format(new Date());
}

function amountOf(sale) {
  return Number(sale.litres || 0) * Number(sale.price || 0);
}

function assertRole(user, permission) {
  if (!permissions[permission]?.includes(user.role)) fail(403, 'Your account does not have permission to do that.');
}

function blankState(station) {
  return {
    settings: { id: 'station', station: station.name, currency: station.currency, tolerance: station.tolerance },
    fuel: structuredClone(defaultFuel),
    suppliers: ['Petrotrade', 'No. 1 Fuel', 'Puma Energy'].map(name => ({ id: id('SUP'), name })),
    purchaseOrders: [], deliveries: [], measurements: [], sales: [], customers: [], repayments: [],
    stockLedger: [], saleReversals: [], shifts: [], expenses: [], adjustments: [], employees: [], pumps: [], audit: []
  };
}

function profileView(row) {
  return {
    id: row.id, name: row.name, email: row.email, role: row.role, active: row.active,
    created_at: row.created_at, company_id: row.company_id, company_name: row.company?.name || null,
    station_id: row.station_id, station_name: row.station?.name || null,
    station_ids: (row.profile_stations || []).map(access => access.station_id)
  };
}

async function profileFor(token) {
  const { admin } = clients();
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  if (authError || !authData.user) return null;
  const { data, error } = await admin.from('profiles')
    .select('id,name,email,role,active,created_at,company_id,company:companies(name,active),station_id,station:stations(name,active,company_id),profile_stations(station_id)')
    .eq('id', authData.user.id).maybeSingle();
  if (error) throw error;
  if (!data || !data.active) return null;
  const stationIds = (data.profile_stations || []).map(access => access.station_id);
  if (data.role === 'System Administrator') return { ...data, id: authData.user.id, stationIds };
  if (!data.company_id || !data.company?.active || !data.station_id || !data.station?.active) return null;
  if (data.station.company_id !== data.company_id) return null;
  if (data.role !== 'Company Manager' && !stationIds.includes(data.station_id)) return null;
  return { ...data, id: authData.user.id, stationIds };
}

async function listStations() {
  const { data, error } = await clients().admin.from('stations')
    .select('id,name,currency,tolerance,active,created_at,company_id').order('name');
  if (error) throw error;
  return data || [];
}

async function listCompanies() {
  const { data, error } = await clients().admin.from('companies')
    .select('id,name,base_currency,tax_jurisdiction,active,created_at').order('name');
  if (error) throw error;
  return data || [];
}

async function readStation(stationId) {
  const { data, error } = await clients().admin.from('station_data')
    .select('version,data').eq('station_id', stationId).maybeSingle();
  if (error) throw error;
  if (!data) fail(404, 'Station data was not found.');
  return { version: Number(data.version), state: data.data };
}

async function saveStation(stationId, version, state, settings = null) {
  const rpc = settings ? 'save_station_data_with_settings' : 'save_station_data';
  const args = {
    p_station_id: stationId, p_expected_version: version, p_data: state
  };
  if (settings) Object.assign(args, {
    p_station_name: settings.station,
    p_currency: settings.currency,
    p_tolerance: settings.tolerance
  });
  const { data, error } = await clients().admin.rpc(rpc, args);
  if (error) throw error;
  if (!data) fail(409, 'Station data changed in another session. Refresh and retry your action.');
}

async function auditPlatform(user, event) {
  const { error } = await clients().admin.from('platform_audit').insert({
    user_id: user.id, user_name: user.name, event
  });
  if (error) throw error;
}

async function getState(user, stationId, state) {
  const result = structuredClone(state);
  const sales = result.sales || [];
  result.settings = result.settings || { station: user.station?.name || 'Mututsva Station', currency: 'USD', tolerance: 150 };
  result.fuel ||= [];
  for (const collection of collections) result[collection] ||= [];
  result.suppliers = result.suppliers.map(s => typeof s === 'string' ? s : s.name);
  result.shifts = result.shifts.map(shift => ({
    ...shift, sales: user.role === 'Fuel Attendant' ? [] : sales.filter(sale => sale.shiftId === shift.id)
  }));
  result.selectedStationId = stationId;
  result.stations = undefined;
  result.users = undefined;
  result.me = {
    id: user.id, name: user.name, email: user.email, role: user.role,
    companyId: user.company_id, companyName: user.company?.name || null, stationId
  };

  if (user.role === 'Cashier') {
    for (const key of ['purchaseOrders', 'deliveries', 'measurements', 'shifts', 'expenses', 'adjustments', 'audit']) result[key] = [];
  } else if (user.role === 'Fuel Attendant') {
    for (const key of ['purchaseOrders', 'deliveries', 'measurements', 'sales', 'expenses', 'adjustments', 'audit', 'customers', 'repayments', 'stockLedger']) result[key] = [];
  } else if (user.role === 'Accountant') {
    for (const key of ['measurements', 'shifts', 'adjustments', 'audit']) result[key] = [];
  } else if (user.role === 'Supervisor') {
    for (const key of ['expenses', 'customers', 'repayments', 'stockLedger']) result[key] = [];
  }
  if (user.role === 'Cashier') result.stockLedger = [];
  return result;
}

async function getPlatformState(user) {
  const companyManager = user.role === 'Company Manager';
  let profileQuery = clients().admin.from('profiles')
    .select('id,name,email,role,active,created_at,company_id,company:companies(name),station_id,station:stations(name),profile_stations(station_id)')
    .order('name');
  let stationsQuery = clients().admin.from('stations')
    .select('id,name,currency,tolerance,active,created_at,company_id').order('name');
  let companiesQuery = clients().admin.from('companies')
    .select('id,name,base_currency,tax_jurisdiction,active,created_at').order('name');
  if (companyManager) {
    profileQuery = profileQuery.eq('company_id', user.company_id);
    stationsQuery = stationsQuery.eq('company_id', user.company_id);
    companiesQuery = companiesQuery.eq('id', user.company_id);
  }
  const [{ data: profiles, error }, { data: stations, error: stationError }, { data: companies, error: companyError }] = await Promise.all([
    profileQuery, stationsQuery, companiesQuery
  ]);
  if (error) throw error;
  if (stationError) throw stationError;
  if (companyError) throw companyError;
  const auditQuery = clients().admin.from('platform_audit')
    .select('event,created_at,user_name').order('id', { ascending: false }).limit(30);
  const { data: audit, error: auditError } = companyManager ? { data: [], error: null } : await auditQuery;
  if (auditError) throw auditError;
  return {
    settings: { station: companyManager ? 'Company administration' : 'Platform administration', currency: 'USD' },
    companies, stations,
    users: (profiles || []).map(profileView),
    audit: (audit || []).map(row => ({ text: row.event, time: new Date(row.created_at).toLocaleString(), user: row.user_name })),
    me: { id: user.id, name: user.name, email: user.email, role: user.role, companyId: user.company_id || null, stationId: null }
  };
}

async function stateFor(user, stationId) {
  if (user.role === 'System Administrator') return getPlatformState(user);
  const station = (await listStations()).find(item => item.id === stationId && item.active);
  if (!station || station.company_id !== user.company_id) fail(403, 'Your account does not have access to this service station.');
  if (user.role !== 'Company Manager' && !user.stationIds.includes(stationId)) fail(403, 'Your account does not have access to this service station.');
  const { state } = await readStation(stationId);
  const result = await getState(user, stationId, state);
  const companyStations = (await listStations()).filter(item =>
    item.active && item.company_id === user.company_id
    && (user.role === 'Company Manager' || user.stationIds.includes(item.id))
  );
  result.stations = companyStations;
  if (user.role === 'Company Manager') {
    const companyState = await getPlatformState(user);
    result.companies = companyState.companies;
    result.users = companyState.users;
  }
  return result;
}

async function refreshUserState(user) {
  return user.role === 'System Administrator'
    ? getPlatformState(user)
    : stateFor(user, user.station_id);
}

function audit(state, user, event) {
  state.audit.unshift({
    id: id('AU'), text: event, user: user.name,
    time: new Date().toLocaleString(), createdAt: new Date().toISOString()
  });
  state.audit = state.audit.slice(0, 1000);
}

function stockChange(state, fuelId, delta, { kind, reference, user }) {
  const fuel = state.fuel.find(item => item.id === fuelId);
  if (!fuel) fail(404, 'Fuel product was not found.');
  const before = fuel.stock, next = before + delta;
  if (next < 0) fail(409, 'Calculated stock cannot become negative.');
  if (next > fuel.capacity) fail(409, 'The transaction would exceed tank capacity.');
  fuel.stock = next;
  state.stockLedger.push({
    id: id('ST'), fuel: fuelId, kind, reference, delta, before, after: next,
    recordedBy: user.name, recordedAt: new Date().toISOString()
  });
}

function fuelName(state, fuelId) {
  return state.fuel.find(fuel => fuel.id === fuelId)?.name || fuelId;
}

async function createCompany(user, body) {
  if (user.role !== 'System Administrator') fail(403, 'Only platform administrators can create companies.');
  const name = text(body.name, 'Company name', 120);
  const baseCurrency = text(body.baseCurrency || 'USD', 'Base currency', 3).toUpperCase();
  const jurisdiction = text(body.taxJurisdiction || 'ZW', 'Tax jurisdiction', 2).toUpperCase();
  if (!/^[A-Z]{3}$/.test(baseCurrency)) fail(400, 'Base currency must be a three-letter code.');
  if (!/^[A-Z]{2}$/.test(jurisdiction)) fail(400, 'Tax jurisdiction must be a two-letter country code.');
  const company = { id: id('CMP'), name, base_currency: baseCurrency, tax_jurisdiction: jurisdiction, active: true };
  const { error } = await clients().admin.from('companies').insert(company);
  if (error) {
    if (error.code === '23505') fail(409, 'A company with this name already exists.');
    throw error;
  }
  await auditPlatform(user, `Company created · ${name}`);
  return getPlatformState(user);
}

async function createStation(user, body) {
  assertRole(user, 'user');
  const name = text(body.name, 'Service station name', 100);
  const currency = text(body.currency || 'USD', 'Currency', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) fail(400, 'Currency must be a three-letter code.');
  const companyId = user.role === 'Company Manager' ? user.company_id : text(body.companyId, 'Company');
  const companies = await listCompanies();
  if (!companies.some(company => company.id === companyId && company.active)) fail(400, 'Choose an active company.');
  const stations = await listStations();
  if (stations.some(station => station.name.toLowerCase() === name.toLowerCase())) fail(409, 'A station with this name already exists.');
  const station = { id: id('STN'), name, currency, tolerance: 150, company_id: companyId, active: true };
  const { error } = await clients().admin.from('stations').insert(station);
  if (error) throw error;
  const initial = blankState(station);
  const { error: saveError } = await clients().admin.from('station_data').insert({ station_id: station.id, version: 1, data: initial });
  if (saveError) {
    await clients().admin.from('stations').delete().eq('id', station.id);
    throw saveError;
  }
  await auditPlatform(user, `Service station added · ${name}`);
  return refreshUserState(user);
}

async function createUser(user, body) {
  assertRole(user, 'user');
  const name = text(body.name, 'Name', 100);
  const email = text(body.email, 'Email', 200).toLowerCase();
  const role = text(body.role, 'Role', 60);
  const password = String(body.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  if (!roles.includes(role)) fail(400, 'Choose a supported role.');
  if (user.role === 'Company Manager' && role === 'System Administrator') fail(403, 'Company managers cannot create platform administrator accounts.');
  if (password.length < 12 || password.length > 128) fail(400, 'Password must be between 12 and 128 characters.');
  const requestedCompanyId = role === 'System Administrator' ? null
    : user.role === 'Company Manager' ? user.company_id
      : role === 'Company Manager' ? text(body.companyId, 'Company')
        : null;
  if (role === 'Company Manager' && user.role !== 'System Administrator' && requestedCompanyId !== user.company_id) {
    fail(403, 'Company managers can only create accounts in their own company.');
  }
  const assignedStations = [...new Set((Array.isArray(body.stationIds) ? body.stationIds : [body.stationId]).filter(Boolean).map(value => text(value, 'Service station')))];
  const allStations = await listStations();
  if (role !== 'System Administrator' && !assignedStations.length) fail(400, 'Assign at least one active service station to this account.');
  const selectedStations = allStations.filter(station => assignedStations.includes(station.id) && station.active);
  if (selectedStations.length !== assignedStations.length) fail(400, 'Choose active service stations for this account.');
  const companyId = role === 'System Administrator' ? null : requestedCompanyId || selectedStations[0].company_id;
  if (selectedStations.some(station => station.company_id !== companyId)) fail(400, 'A user can only be assigned to stations within one company.');
  if (role === 'Company Manager' && !companyId) fail(400, 'Choose a company for this account.');
  const stationId = role === 'System Administrator' ? null : assignedStations[0];
  const { data, error } = await clients().admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) {
    if (error.status === 422 || /already|registered/i.test(error.message)) fail(409, 'That email address already has an account.');
    throw error;
  }
  const { error: profileError } = await clients().admin.from('profiles').insert({
    id: data.user.id, name, email, role, company_id: companyId, station_id: stationId, active: true
  });
  if (profileError) {
    await clients().admin.auth.admin.deleteUser(data.user.id);
    throw profileError;
  }
  if (assignedStations.length) {
    const { error: assignmentError } = await clients().admin.from('profile_stations')
      .insert(assignedStations.map(assignedStationId => ({ profile_id: data.user.id, station_id: assignedStationId })));
    if (assignmentError) {
      await clients().admin.from('profiles').delete().eq('id', data.user.id);
      await clients().admin.auth.admin.deleteUser(data.user.id);
      throw assignmentError;
    }
  }
  await auditPlatform(user, `User account created · ${email} · ${role}`);
  return refreshUserState(user);
}

async function applyPlatformAction(user, body) {
  if (body.type === 'company') return createCompany(user, body);
  if (body.type === 'station') return createStation(user, body);
  if (body.type === 'user') return createUser(user, body);

  assertRole(user, 'user');
  const targetId = text(body.id, 'User');
  if (targetId === user.id) fail(400, 'You cannot change your own account access.');
  const { data: target, error } = await clients().admin.from('profiles')
    .select('id,name,email,role,active,company_id,station_id').eq('id', targetId).maybeSingle();
  if (error) throw error;
  if (!target) fail(404, 'User not found.');
  if (user.role === 'Company Manager' && (target.company_id !== user.company_id || target.role === 'System Administrator')) {
    fail(403, 'You can only manage user accounts within your company.');
  }

  if (body.type === 'userStatus') {
    if (typeof body.active !== 'boolean') fail(400, 'Choose whether the account should be active.');
    if (target.active && target.role === 'System Administrator' && !body.active) {
      const { count, error: countError } = await clients().admin.from('profiles')
        .select('id', { count: 'exact', head: true }).eq('role', 'System Administrator').eq('active', true);
      if (countError) throw countError;
      if (count <= 1) fail(409, 'At least one active platform administrator must remain.');
    }
    const { error: updateError } = await clients().admin.from('profiles').update({ active: body.active }).eq('id', targetId);
    if (updateError) throw updateError;
    await clients().admin.auth.admin.signOut(targetId, 'global');
    await auditPlatform(user, `User account ${body.active ? 'activated' : 'deactivated'} · ${targetId}`);
    return refreshUserState(user);
  }

  if (body.type === 'userAccess') {
    const role = text(body.role, 'Role', 60);
    if (!roles.includes(role)) fail(400, 'Choose a supported role.');
    if (user.role === 'Company Manager' && role === 'System Administrator') fail(403, 'Company managers cannot assign platform administrator access.');
    const assignedStations = [...new Set((Array.isArray(body.stationIds) ? body.stationIds : [body.stationId]).filter(Boolean).map(value => text(value, 'Service station')))];
    const allStations = await listStations();
    const selectedStations = allStations.filter(station => assignedStations.includes(station.id) && station.active);
    if (role !== 'System Administrator' && (!assignedStations.length || selectedStations.length !== assignedStations.length)) {
      fail(400, 'Assign at least one active service station to this account.');
    }
    const companyId = role === 'System Administrator' ? null
      : user.role === 'Company Manager' ? user.company_id
        : role === 'Company Manager' ? text(body.companyId, 'Company')
          : selectedStations[0].company_id;
    if (selectedStations.some(station => station.company_id !== companyId)) fail(400, 'A user can only be assigned to stations within one company.');
    if (user.role === 'Company Manager' && companyId !== user.company_id) fail(403, 'You can only assign users within your company.');
    if (target.active && target.role === 'System Administrator' && role !== 'System Administrator') {
      const { count, error: countError } = await clients().admin.from('profiles')
        .select('id', { count: 'exact', head: true }).eq('role', 'System Administrator').eq('active', true);
      if (countError) throw countError;
      if (count <= 1) fail(409, 'At least one active platform administrator must remain.');
    }
    const { error: accessError } = await clients().admin.rpc('set_profile_access', {
      p_profile_id: targetId,
      p_role: role,
      p_company_id: companyId,
      p_station_ids: assignedStations
    });
    if (accessError) throw accessError;
    await clients().admin.auth.admin.signOut(targetId, 'global');
    await auditPlatform(user, `Account access updated · ${target.email} · ${role}`);
    return refreshUserState(user);
  }

  if (body.type === 'userPassword') {
    const password = String(body.password || '');
    if (password.length < 12 || password.length > 128) fail(400, 'Password must be between 12 and 128 characters.');
    const { error: updateError } = await clients().admin.auth.admin.updateUserById(targetId, { password });
    if (updateError) throw updateError;
    await clients().admin.auth.admin.signOut(targetId, 'global');
    await auditPlatform(user, `Password reset · ${target.email}`);
    return refreshUserState(user);
  }
  fail(400, 'Unknown platform action.');
}

function imageLogo(value) {
  const logo = String(value || '').trim();
  if (!logo) return null;
  if (logo.length > 550_000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(logo)) fail(400, 'Upload a PNG, JPG, or WebP image no larger than 400 KB.');
  const data = Buffer.from(logo.split(',')[1], 'base64');
  if (data.length > 400 * 1024) fail(400, 'Logo must be no larger than 400 KB.');
  return logo;
}

async function applyStationAction(user, stationId, originalState, body) {
  const state = structuredClone(originalState);
  const type = text(body.type, 'Action type', 40);
  if (type === 'employee') {
    assertRole(user, 'configure');
    state.employees ||= [];
    const employeeId = text(body.id || id('EMP'), 'Employee');
    const employee = {
      id: employeeId,
      name: text(body.name, 'Employee name', 100),
      email: String(body.email || '').trim().slice(0, 200),
      phone: String(body.phone || '').trim().slice(0, 40),
      role: text(body.role || 'Employee', 'Job role', 60),
      active: body.active !== false,
      updatedAt: new Date().toISOString()
    };
    const existing = state.employees.findIndex(item => item.id === employeeId);
    if (existing >= 0) state.employees[existing] = employee; else state.employees.push(employee);
    audit(state, user, `Employee record saved · ${employee.name}`);
  } else if (type === 'pump') {
    assertRole(user, 'configure');
    state.pumps ||= [];
    const pumpId = text(body.id || id('PMP'), 'Pump');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    const pump = { id: pumpId, name: text(body.name, 'Pump name', 60), fuel: fuel.id, active: body.active !== false, updatedAt: new Date().toISOString() };
    const existing = state.pumps.findIndex(item => item.id === pumpId);
    if (existing >= 0) state.pumps[existing] = pump; else state.pumps.push(pump);
    audit(state, user, `Pump record saved · ${pump.name}`);
  } else if (type === 'purchaseOrder') {
    assertRole(user, 'delivery');
    const supplier = text(body.supplier, 'Supplier');
    if (!state.suppliers.some(item => (typeof item === 'string' ? item : item.name) === supplier)) fail(400, 'Choose a configured supplier.');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    state.purchaseOrders.push({ id: id('PO'), supplier, fuel: fuel.id, quantity: number(body.quantity, 'Ordered quantity', { min: .1, max: fuel.capacity }), cost: number(body.cost, 'Agreed purchase price', { min: .01, max: 10000 }), date: text(body.date, 'Order date', 20), reference: String(body.reference || '').slice(0, 120), notes: String(body.notes || '').slice(0, 500), status: 'Pending approval', received: 0, requestedBy: user.name, createdAt: new Date().toISOString() });
    audit(state, user, `Purchase order requested · ${supplier} · ${fuel.name}`);
  } else if (type === 'purchaseOrderReview') {
    assertRole(user, 'approveDelivery');
    const order = state.purchaseOrders.find(item => item.id === text(body.id, 'Purchase order') && item.status === 'Pending approval');
    if (!order) fail(409, 'Purchase order is not awaiting approval.');
    if (!['Approved', 'Rejected'].includes(body.outcome)) fail(400, 'Choose an approval outcome.');
    if (body.outcome === 'Rejected') order.reviewNote = text(body.note, 'Rejection reason', 500);
    else order.reviewNote = String(body.note || '').slice(0, 500);
    order.status = body.outcome; order.reviewedBy = user.name; order.reviewedAt = new Date().toISOString();
    audit(state, user, `Purchase order ${order.id} ${order.status.toLowerCase()}`);
  } else if (type === 'sale') {
    assertRole(user, 'sale');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    const litres = number(body.litres, 'Litres', { min: .01, max: 100000 });
    const method = text(body.method, 'Payment method', 40), pump = text(body.pump, 'Pump');
    if (!['Cash', 'Bank card', 'Mobile money', 'Bank transfer', 'Customer credit'].includes(method)) fail(400, 'Unsupported payment method.');
    if (litres > fuel.stock) fail(409, 'Sale exceeds calculated available stock.');
    const shift = state.shifts.find(item => item.pump === pump && item.fuel === fuel.id && item.status === 'Open');
    if (!shift) fail(409, 'Open a matching pump shift before recording sales for this pump.');
    const sale = { id: id('TX'), shiftId: shift.id, fuel: fuel.id, litres, price: fuel.price, method, customer: text(body.customer || 'Walk-in', 'Customer'), pump, date: dateToday(), time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) };
    if (method === 'Customer credit') {
      const customer = state.customers.find(item => item.name.toLowerCase() === sale.customer.toLowerCase() && item.active !== false);
      if (!customer) fail(400, 'Customer credit requires an active registered account.');
      const balance = state.sales.filter(item => item.method === method && item.customerId === customer.id && !item.reversedAt).reduce((sum, item) => sum + amountOf(item), 0)
        - state.repayments.filter(item => item.customerId === customer.id).reduce((sum, item) => sum + item.amount, 0);
      if (balance + litres * fuel.price > customer.creditLimit) fail(409, 'This sale would exceed the customer credit limit.');
      sale.customerId = customer.id;
    }
    stockChange(state, fuel.id, -litres, { kind: 'POS sale', reference: sale.id, user });
    state.sales.push(sale); audit(state, user, `Sale ${sale.id} recorded · ${method}`);
  } else if (type === 'delivery') {
    assertRole(user, 'delivery');
    const order = state.purchaseOrders.find(item => item.id === text(body.orderId, 'Approved purchase order'));
    if (!order || ['Pending approval', 'Rejected', 'Received'].includes(order.status)) fail(409, 'Choose an approved purchase order with quantity remaining.');
    const supplier = text(body.supplier, 'Supplier');
    if (supplier !== order.supplier || body.fuel !== order.fuel) fail(400, 'Supplier and fuel must match the purchase order.');
    const fuel = state.fuel.find(item => item.id === order.fuel);
    if (!fuel) fail(404, 'Fuel product was not found.');
    const quantity = number(body.quantity, 'Quantity', { min: .1, max: fuel.capacity });
    const outstanding = order.quantity - order.received - state.deliveries.filter(item => item.orderId === order.id && item.status === 'Pending').reduce((sum, item) => sum + item.quantity, 0);
    if (quantity > outstanding) fail(409, 'Delivery exceeds the unreceived quantity on the order.');
    state.deliveries.push({ id: id('DL'), orderId: order.id, supplier, fuel: fuel.id, quantity, cost: number(body.cost, 'Purchase price', { min: .01, max: 10000 }), date: text(body.date, 'Delivery date', 20), invoice: String(body.invoice || '').slice(0, 100), notes: String(body.notes || '').slice(0, 500), status: 'Pending' });
    audit(state, user, 'Delivery recorded · awaiting approval');
  } else if (type === 'deliveryReview') {
    assertRole(user, 'approveDelivery');
    const delivery = state.deliveries.find(item => item.id === text(body.id, 'Delivery') && item.status === 'Pending');
    if (!delivery) fail(409, 'Delivery is not awaiting review.');
    if (!['Approved', 'Rejected'].includes(body.outcome)) fail(400, 'Choose an approval outcome.');
    if (body.outcome === 'Approved') {
      stockChange(state, delivery.fuel, delivery.quantity, { kind: 'Approved delivery', reference: delivery.id, user });
      const order = state.purchaseOrders.find(item => item.id === delivery.orderId);
      if (order) { order.received = Number(order.received || 0) + delivery.quantity; order.status = order.received >= order.quantity ? 'Received' : 'Partially received'; }
    }
    delivery.status = body.outcome; delivery.reviewNote = body.outcome === 'Rejected' ? text(body.note, 'Rejection reason', 500) : String(body.note || '').slice(0, 500);
    delivery.reviewedBy = user.name; delivery.reviewedAt = new Date().toISOString();
    audit(state, user, `Delivery ${delivery.id} ${delivery.status.toLowerCase()}`);
  } else if (type === 'measurement') {
    assertRole(user, 'measurement');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    const date = new Date(body.date); if (Number.isNaN(date.getTime())) fail(400, 'Enter a valid measurement date and time.');
    const quantity = number(body.quantity, 'Measured quantity', { max: fuel.capacity * 1.2 });
    state.measurements.push({ id: id('TM'), fuel: fuel.id, quantity, date: String(body.date).slice(0, 10), time: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), note: String(body.note || '').slice(0, 500), variance: fuel.stock - quantity, recordedBy: user.name });
    audit(state, user, `Tank measurement recorded for ${fuel.name}`);
  } else if (type === 'adjustment') {
    assertRole(user, 'adjustment');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    const quantity = number(body.quantity, 'Adjustment', { min: -fuel.capacity, max: fuel.capacity });
    if (quantity === 0) fail(400, 'Adjustment cannot be zero.');
    state.adjustments.push({ id: id('AD'), fuel: fuel.id, quantity, reason: text(body.reason, 'Reason', 500), date: dateToday(), status: 'Pending', requestedBy: user.name });
    audit(state, user, `Stock adjustment requested for ${fuel.name}`);
  } else if (type === 'adjustmentReview') {
    assertRole(user, 'approveAdjustment');
    const adjustment = state.adjustments.find(item => item.id === text(body.id, 'Adjustment') && item.status === 'Pending');
    if (!adjustment) fail(409, 'Adjustment is not awaiting review.');
    if (body.outcome === 'Approved') stockChange(state, adjustment.fuel, adjustment.quantity, { kind: 'Approved adjustment', reference: adjustment.id, user });
    else if (body.outcome === 'Rejected') adjustment.reviewNote = text(body.note, 'Rejection reason', 500);
    else fail(400, 'Choose an approval outcome.');
    adjustment.status = body.outcome; adjustment.reviewedBy = user.name; adjustment.reviewedAt = new Date().toISOString();
    audit(state, user, `Stock adjustment ${adjustment.status.toLowerCase()} · ${fuelName(state, adjustment.fuel)}`);
  } else if (type === 'shiftOpen') {
    assertRole(user, 'shiftOpen');
    const pump = text(body.pump, 'Pump', 40);
    if (state.shifts.some(item => item.pump === pump && item.status === 'Open')) fail(409, 'That pump already has an open shift.');
    const fuel = state.fuel.find(item => item.id === text(body.fuel, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    state.shifts.push({ id: id('SH'), attendant: text(body.attendant, 'Attendant'), pump, fuel: fuel.id, price: fuel.price, opening: number(body.opening, 'Opening meter'), closing: null, status: 'Open', date: text(body.date, 'Shift date', 20), opened: text(body.time, 'Opening time', 20), collections: {} });
    audit(state, user, `Pump shift opened · ${pump}`);
  } else if (type === 'shiftClose') {
    assertRole(user, 'shiftClose');
    const shift = state.shifts.find(item => item.id === text(body.id, 'Shift') && item.status === 'Open');
    if (!shift) fail(409, 'Shift is not open.');
    const closing = number(body.closing, 'Closing meter');
    if (closing < shift.opening) fail(400, 'Closing meter cannot be below opening meter.');
    shift.closing = closing; shift.closed = text(body.closed, 'Closing time', 20); shift.collections = {};
    for (const method of ['Cash', 'Bank card', 'Mobile money', 'Bank transfer', 'Customer credit']) shift.collections[method] = number(body.collections?.[method] || 0, `${method} collection`);
    shift.note = String(body.note || '').slice(0, 500); shift.status = 'Pending review';
    audit(state, user, `Shift ${shift.id} closed · pending manager review`);
  } else if (type === 'shiftReview') {
    assertRole(user, 'shiftReview');
    const shift = state.shifts.find(item => item.id === text(body.id, 'Shift') && item.status === 'Pending review');
    if (!shift) fail(409, 'Shift is not awaiting review.');
    if (!['Closed', 'Pending review'].includes(body.outcome)) fail(400, 'Choose an outcome.');
    const expected = (shift.closing - shift.opening) * (shift.price || state.fuel.find(item => item.id === shift.fuel)?.price || 0);
    const collected = Object.values(shift.collections || {}).reduce((sum, value) => sum + Number(value || 0), 0);
    const note = String(body.note || '').trim();
    if (Math.abs(expected - collected) > 1 && !note) fail(400, 'A reconciliation variance requires review notes.');
    shift.note = note; shift.status = body.outcome; shift.reviewedBy = user.name; shift.reviewedAt = new Date().toISOString();
    audit(state, user, `Shift ${shift.id} ${shift.status === 'Closed' ? 'approved and closed' : 'returned for follow-up'}`);
  } else if (type === 'saleReversal') {
    assertRole(user, 'saleReversal');
    const sale = state.sales.find(item => item.id === text(body.id, 'Sale') && !item.reversedAt);
    if (!sale) fail(409, 'Sale not found or already reversed.');
    if (state.saleReversals.some(item => item.saleId === sale.id && item.status === 'Pending')) fail(409, 'A reversal request is already pending for this sale.');
    state.saleReversals.push({ id: id('RV'), saleId: sale.id, reason: text(body.reason, 'Reversal reason', 500), status: 'Pending', requestedBy: user.name, requestedAt: new Date().toISOString() });
    audit(state, user, `Reversal requested for sale ${sale.id}`);
  } else if (type === 'saleReversalReview') {
    assertRole(user, 'approveSaleReversal');
    const reversal = state.saleReversals.find(item => item.id === text(body.id, 'Reversal request') && item.status === 'Pending');
    if (!reversal) fail(409, 'Reversal is not awaiting review.');
    const sale = state.sales.find(item => item.id === reversal.saleId);
    if (!sale || sale.reversedAt) fail(409, 'Sale was already reversed.');
    if (!['Approved', 'Rejected'].includes(body.outcome)) fail(400, 'Choose an approval outcome.');
    if (body.outcome === 'Rejected') reversal.reviewNote = text(body.note, 'Rejection reason', 500);
    else {
      sale.reversedAt = new Date().toISOString(); sale.reversedBy = user.name;
      if (body.restoreStock === true) stockChange(state, sale.fuel, sale.litres, { kind: 'Approved sale reversal (undispensed fuel)', reference: sale.id, user });
      reversal.stockRestored = body.restoreStock === true; reversal.reviewNote = String(body.note || '').slice(0, 500);
    }
    reversal.status = body.outcome; reversal.reviewedBy = user.name; reversal.reviewedAt = new Date().toISOString();
    audit(state, user, `Sale ${sale.id} reversal ${reversal.status.toLowerCase()}`);
  } else if (type === 'customer') {
    assertRole(user, 'configure');
    const name = text(body.name, 'Customer name', 120);
    if (state.customers.some(item => item.name.toLowerCase() === name.toLowerCase())) fail(409, 'A customer with this name already exists.');
    state.customers.push({ id: id('CUS'), name, contact: String(body.contact || '').trim().slice(0, 160), creditLimit: number(body.creditLimit, 'Credit limit'), active: true, createdAt: new Date().toISOString(), createdBy: user.name });
    audit(state, user, `Credit customer account created · ${name}`);
  } else if (type === 'repayment') {
    assertRole(user, 'expense');
    const customer = state.customers.find(item => item.id === text(body.customerId, 'Customer') && item.active !== false);
    if (!customer) fail(404, 'Active customer account was not found.');
    const balance = state.sales.filter(item => item.method === 'Customer credit' && item.customerId === customer.id && !item.reversedAt).reduce((sum, item) => sum + amountOf(item), 0) - state.repayments.filter(item => item.customerId === customer.id).reduce((sum, item) => sum + item.amount, 0);
    const amount = number(body.amount, 'Repayment amount', { min: .01 });
    if (amount > balance) fail(409, 'Repayment cannot exceed the outstanding balance.');
    state.repayments.push({ id: id('RP'), customerId: customer.id, customer: customer.name, amount, method: text(body.method, 'Payment method', 40), reference: String(body.reference || '').slice(0, 120), date: text(body.date, 'Payment date', 20), recordedBy: user.name, recordedAt: new Date().toISOString() });
    audit(state, user, `Customer repayment recorded · ${customer.name} · ${amount.toFixed(2)}`);
  } else if (type === 'expense') {
    assertRole(user, 'expense');
    const expense = { id: id('EX'), description: text(body.description, 'Description'), category: text(body.category, 'Category', 50), amount: number(body.amount, 'Amount', { min: .01 }), date: text(body.date, 'Expense date', 20), note: String(body.note || '').slice(0, 500), status: 'Recorded' };
    state.expenses.push(expense); audit(state, user, `Expense recorded · $${expense.amount.toFixed(2)}`);
  } else if (type === 'fuelUpdate') {
    assertRole(user, 'configure');
    const fuel = state.fuel.find(item => item.id === text(body.id, 'Fuel product'));
    if (!fuel) fail(404, 'Fuel product was not found.');
    fuel.name = text(body.name, 'Product name', 50); fuel.price = number(body.price, 'Selling price', { min: .01, max: 10000 });
    fuel.capacity = number(body.capacity, 'Tank capacity', { min: 1, max: 1e7 }); fuel.color = String(body.color || fuel.color).slice(0, 20);
    if (fuel.stock > fuel.capacity) fail(409, 'Tank capacity cannot be lower than current stock.');
    audit(state, user, `Fuel product settings updated · ${fuel.name}`);
  } else if (type === 'stationLogo') {
    assertRole(user, 'configure'); state.settings.logo = imageLogo(body.logo);
    audit(state, user, state.settings.logo ? 'Station logo updated' : 'Station logo removed');
  } else if (type === 'supplier') {
    assertRole(user, 'configure');
    const name = text(body.name, 'Supplier', 100);
    if (state.suppliers.some(item => (typeof item === 'string' ? item : item.name).toLowerCase() === name.toLowerCase())) fail(409, 'Supplier already exists.');
    state.suppliers.push({ id: id('SUP'), name }); audit(state, user, `Supplier added · ${name}`);
  } else if (type === 'settings') {
    assertRole(user, 'configure');
    const station = text(body.station, 'Station name', 100), currency = text(body.currency, 'Currency', 3).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) fail(400, 'Currency must be a three-letter code.');
    state.settings.station = station; state.settings.currency = currency; state.settings.tolerance = number(body.tolerance, 'Tank variance tolerance', { max: 100000 });
    audit(state, user, 'Station settings updated');
  } else {
    fail(400, 'Unknown action.');
  }

  return state;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (path === '/api/healthz' || path === '/healthz') {
    try {
      const { error } = await clients().admin.from('profiles').select('id', { head: true, count: 'exact' }).limit(1);
      if (error) throw error;
      res.status(200).json({ status: 'ok', database: 'ok', timestamp: new Date().toISOString() });
    } catch (error) {
      res.status(503).json({ status: 'degraded', database: 'error', timestamp: new Date().toISOString() });
    }
    return;
  }
  if (!path.startsWith('/api/')) { res.status(404).json({ error: 'API route not found.' }); return; }
  if (!new Set(['/api/setup-status', '/api/setup', '/api/login', '/api/refresh', '/api/logout', '/api/state', '/api/action', '/api/backup', '/api/restore', '/api/password-recovery']).has(path)) {
    res.status(404).json({ error: 'API route not found.' }); return;
  }
  const { admin, public: publicSupabase } = clients();

  if (path === '/api/setup-status' && req.method === 'GET') {
    const { count, error } = await admin.from('profiles').select('id', { count: 'exact', head: true });
    if (error) throw error;
    res.status(200).json({ needsSetup: count === 0 }); return;
  }

  if (path === '/api/setup' && req.method === 'POST') {
    const body = req.body || {};
    const name = text(body.name, 'Name', 100), email = text(body.email, 'Email', 200).toLowerCase();
    const password = String(body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
    if (password.length < 12 || password.length > 128) fail(400, 'Password must be between 12 and 128 characters.');
    const { data: created, error: createError } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (createError) {
      if (createError.status === 422 || /already|registered/i.test(createError.message)) fail(409, 'That email address already has an account.');
      throw createError;
    }
    const stationId = id('STN');
    const initialData = blankState({ name: 'Mututsva Station', currency: 'USD', tolerance: 150 });
    const { data: bootstrapped, error: bootstrapError } = await admin.rpc('bootstrap_first_admin', {
      p_user_id: created.user.id, p_name: name, p_email: email, p_station_id: stationId,
      p_station_name: 'Mututsva Station', p_station_data: initialData
    });
    if (bootstrapError || !bootstrapped) {
      await admin.auth.admin.deleteUser(created.user.id);
      if (bootstrapError) throw bootstrapError;
      fail(409, 'Initial setup has already been completed.');
    }
    const { data: signIn, error: signInError } = await publicSupabase.auth.signInWithPassword({ email, password });
    if (signInError) throw signInError;
    const profile = await profileFor(signIn.session.access_token);
    res.status(201).json({ state: await getPlatformState(profile), session: signIn.session }); return;
  }

  if (path === '/api/login' && req.method === 'POST') {
    const body = req.body || {};
    const email = text(body.email, 'Email', 200).toLowerCase();
    const password = String(body.password || '');
    const { data, error } = await publicSupabase.auth.signInWithPassword({ email, password });
    if (error || !data.session) fail(401, 'Email or password is incorrect.');
    const user = await profileFor(data.session.access_token);
    if (!user) {
      await publicSupabase.auth.signOut({ scope: 'local' });
      fail(403, 'This account is inactive or has no active station assignment.');
    }
    const stationId = user.role === 'System Administrator' ? (await listStations()).find(station => station.active)?.id : user.station_id;
    const state = user.role === 'System Administrator' ? await getPlatformState(user) : await stateFor(user, stationId);
    res.status(200).json({ state, session: data.session }); return;
  }

  if (path === '/api/password-recovery' && req.method === 'POST') {
    const email = text(req.body?.email, 'Email', 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
    const origin = String(req.headers.origin || '');
    const redirectTo = origin ? `${origin}/` : undefined;
    const { error } = await publicSupabase.auth.resetPasswordForEmail(email, redirectTo ? { redirectTo } : {});
    if (error) throw error;
    res.status(200).json({ ok: true, message: 'If that account exists, password recovery instructions have been sent.' }); return;
  }

  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (path === '/api/refresh' && req.method === 'POST') {
    const refreshToken = String(req.body?.refreshToken || '');
    if (!refreshToken) fail(401, 'Please sign in to continue.');
    const { data, error } = await publicSupabase.auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data.session) fail(401, 'Your session expired. Please sign in again.');
    const user = await profileFor(data.session.access_token);
    if (!user) fail(403, 'This account is inactive or has no active station assignment.');
    res.status(200).json({ session: data.session }); return;
  }
  if (path === '/api/logout' && req.method === 'POST') {
    if (token) await admin.auth.admin.signOut(token, 'local');
    res.status(200).json({ ok: true }); return;
  }

  const user = token ? await profileFor(token) : null;
  if (!user) fail(401, 'Please sign in to continue.');
  if (path === '/api/backup' && req.method === 'GET') {
    if (!['System Administrator', 'Company Manager', 'Station Manager'].includes(user.role)) fail(403, 'Station backup access requires an administrator or station manager.');
    const stationId = url.searchParams.get('stationId') || user.station_id;
    if (!stationId) fail(400, 'Choose a service station.');
    const { version, state } = await readStation(stationId);
    const snapshot = { format: 'mututsva-station-backup', formatVersion: 1, exportedAt: new Date().toISOString(), stationId, state: await stateFor(user, stationId) };
    const name = String(snapshot.state.settings?.station || 'station').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="mututsva-${name}-${snapshot.exportedAt.slice(0, 10)}.json"`);
    res.status(200).json(snapshot); return;
  }
  if (path === '/api/restore' && req.method === 'POST') {
    if (!['System Administrator', 'Company Manager', 'Station Manager'].includes(user.role)) fail(403, 'Station restore access requires an administrator or station manager.');
    const stationId = url.searchParams.get('stationId') || user.station_id;
    const body = req.body || {};
    if (body.format !== 'mututsva-station-backup' || body.formatVersion !== 1 || !body.state || typeof body.state !== 'object') fail(400, 'Choose a valid Mututsva station backup file.');
    const { version } = await readStation(stationId);
    await saveStation(stationId, version, body.state, body.state.settings || null);
    res.status(200).json({ state: await stateFor(user, stationId) }); return;
  }
  if (path === '/api/state' && req.method === 'GET') {
    if (user.role === 'System Administrator') {
      res.status(200).json({ state: await getPlatformState(user) }); return;
    }
    const stationId = url.searchParams.get('stationId') || user.station_id;
    res.status(200).json({ state: await stateFor(user, stationId) }); return;
  }
  if (path === '/api/action' && req.method === 'POST') {
    const body = req.body || {};
    if (user.role === 'System Administrator' || (user.role === 'Company Manager' && ['company', 'station', 'user', 'userAccess', 'userPassword', 'userStatus'].includes(body.type))) {
      if (user.role === 'System Administrator' && !['company', 'station', 'user', 'userAccess', 'userPassword', 'userStatus'].includes(body.type)) fail(403, 'Platform administrators can manage companies, stations, and accounts only.');
      res.status(200).json({ state: await applyPlatformAction(user, body) }); return;
    }
    const stationId = url.searchParams.get('stationId') || user.station_id;
    const { version, state } = await readStation(stationId);
    await stateFor(user, stationId);
    const next = await applyStationAction(user, stationId, state, body);
    await saveStation(stationId, version, next, body.type === 'settings' ? next.settings : null);
    res.status(200).json({ state: await stateFor(user, stationId) }); return;
  }
  fail(404, 'API route not found.');
}

export default async function handler(req, res) {
  try {
    await handle(req, res);
  } catch (error) {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error('API request failed:', error.message);
    res.status(status).json({ error: status >= 500 ? 'An unexpected server error occurred.' : error.message });
  }
}
