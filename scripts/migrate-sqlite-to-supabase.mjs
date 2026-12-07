import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const databasePath = resolve(process.env.DB_PATH || 'data/mututsva.sqlite');
const supabaseUrl = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !serviceKey) {
  throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.');
}

const db = new DatabaseSync(databasePath, { readOnly: true });
const hasTable = name => db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name);
if (!hasTable('users') || !hasTable('records')) {
  throw new Error(`The SQLite database at ${databasePath} does not contain the expected users and records tables.`);
}

const columns = table => new Set(db.prepare(`pragma table_info("${table}")`).all().map(row => row.name));
const stationColumns = hasTable('stations') ? columns('stations') : new Set();
const recordColumns = columns('records');
const userColumns = columns('users');
const readSettings = () => {
  const row = db.prepare("select data from records where collection='settings' and id='station'").get();
  return row ? JSON.parse(row.data) : {};
};
const oldSettings = readSettings();
const oldStations = stationColumns.size
  ? db.prepare('select * from stations order by created_at, id').all()
  : [{ id: 'STN-MAIN', name: oldSettings.station || 'Mututsva Station', currency: oldSettings.currency || 'USD', tolerance: oldSettings.tolerance || 150, active: 1 }];
if (!oldStations.length) {
  oldStations.push({ id: 'STN-MAIN', name: oldSettings.station || 'Mututsva Station', currency: oldSettings.currency || 'USD', tolerance: oldSettings.tolerance || 150, active: 1 });
}

const recordQuery = recordColumns.has('station_id')
  ? 'select station_id, collection, id, data from records order by collection, id'
  : 'select collection, id, data from records order by collection, id';
const oldRecords = db.prepare(recordQuery).all();
const oldUsers = db.prepare('select * from users order by created_at, id').all();
const oldAudit = hasTable('audit')
  ? db.prepare('select user_name, event, created_at, station_id from audit order by seq').all()
  : [];

const collections = ['fuel', 'suppliers', 'purchaseOrders', 'deliveries', 'measurements', 'sales', 'customers', 'repayments', 'stockLedger', 'saleReversals', 'shifts', 'expenses', 'adjustments', 'audit'];
const defaultFuel = [
  { id: 'petrol', name: 'Petrol', price: 1.48, stock: 0, capacity: 20000, color: '#4b966b' },
  { id: 'diesel', name: 'Diesel', price: 1.52, stock: 0, capacity: 15000, color: '#d1a04a' },
  { id: 'blend', name: 'Blend', price: 1.42, stock: 0, capacity: 8000, color: '#7398a0' }
];
const blankState = station => ({
  settings: { id: 'station', station: station.name, currency: station.currency || 'USD', tolerance: Number(station.tolerance) || 150 },
  fuel: structuredClone(defaultFuel),
  suppliers: ['Petrotrade', 'No. 1 Fuel', 'Puma Energy'].map(name => ({ id: `SUP-${name}`, name })),
  purchaseOrders: [], deliveries: [], measurements: [], sales: [], customers: [], repayments: [],
  stockLedger: [], saleReversals: [], shifts: [], expenses: [], adjustments: [], audit: []
});
const firstOldStationId = oldStations[0].id;
const sourceStationId = row => recordColumns.has('station_id') && row.station_id ? row.station_id : firstOldStationId;
const stateByOldId = new Map(oldStations.map(station => [station.id, blankState(station)]));
for (const row of oldRecords) {
  if (row.collection === 'settings') continue;
  const state = stateByOldId.get(sourceStationId(row));
  if (!state || !collections.includes(row.collection)) continue;
  const record = JSON.parse(row.data);
  if (Array.isArray(state[row.collection])) state[row.collection].push(record);
}
for (const row of oldRecords.filter(record => record.collection === 'settings')) {
  const settings = JSON.parse(row.data);
  const state = stateByOldId.get(sourceStationId(row));
  if (state) state.settings = { ...state.settings, ...settings };
}
for (const row of oldAudit) {
  const oldId = row.station_id || firstOldStationId;
  const state = stateByOldId.get(oldId);
  if (state) state.audit.push({
    id: `legacy-${state.audit.length + 1}`,
    text: row.event,
    user: row.user_name,
    time: row.created_at,
    createdAt: row.created_at
  });
}

const supabase = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
const { data: profiles, error: profileError } = await supabase.from('profiles')
  .select('id,email,role,active,station_id');
if (profileError) throw profileError;
if (!(profiles || []).some(profile => profile.role === 'System Administrator' && profile.active)) {
  throw new Error('Create and sign in to the first Supabase platform administrator before importing data.');
}

const { data: currentStations, error: stationError } = await supabase.from('stations')
  .select('id,name,currency,tolerance,active').order('name');
if (stationError) throw stationError;
if (!currentStations?.length) throw new Error('Create the initial station before importing data.');

const migrationKey = 'mututsva-sqlite-v1';
const { data: previousImport, error: importCheckError } = await supabase.from('legacy_imports')
  .select('status').eq('source', migrationKey).maybeSingle();
if (importCheckError) throw importCheckError;
if (previousImport) {
  throw new Error(`A SQLite import is already marked "${previousImport.status}". Inspect the imported data before attempting any retry.`);
}
const dryRun = process.env.CONFIRM_SUPABASE_IMPORT !== 'YES';
const targetId = process.env.MIGRATION_TARGET_STATION_ID;
const sourceToTarget = new Map();
const existingNames = new Map(currentStations.map(station => [station.name.toLowerCase(), station]));
const firstTarget = targetId
  ? currentStations.find(station => station.id === targetId)
  : currentStations.length === 1 ? currentStations[0] : existingNames.get(String(oldStations[0].name).toLowerCase());
if (!firstTarget) {
  throw new Error('Set MIGRATION_TARGET_STATION_ID to an existing empty station, or reduce the existing station list to one station.');
}
for (const [index, station] of oldStations.entries()) {
  const match = index === 0 ? firstTarget : existingNames.get(String(station.name).toLowerCase());
  sourceToTarget.set(station.id, match?.id || station.id);
}

const targetIds = [...new Set(sourceToTarget.values())];
const { data: currentData, error: dataError } = await supabase.from('station_data')
  .select('station_id,data').in('station_id', targetIds);
if (dataError) throw dataError;
const hasOperationalData = data =>
  (Array.isArray(data?.fuel) && data.fuel.some(fuel => Number(fuel.stock) > 0))
  || ['purchaseOrders', 'deliveries', 'measurements', 'sales', 'customers', 'repayments', 'stockLedger', 'saleReversals', 'shifts', 'expenses', 'adjustments', 'audit']
    .some(key => Array.isArray(data?.[key]) && data[key].length > 0);
for (const row of currentData || []) {
  if (hasOperationalData(row.data)) {
    throw new Error(`Station ${row.station_id} already has operational data. Choose a new empty target station; existing records will not be overwritten.`);
  }
}

const importedStaff = oldUsers.filter(user => user.role !== 'System Administrator' && userColumns.has('email'));
const supportedStaffRoles = ['Station Manager', 'Supervisor', 'Cashier', 'Fuel Attendant', 'Accountant'];
const invalidUsers = importedStaff.filter(user => !supportedStaffRoles.includes(user.role));
if (invalidUsers.length) {
  throw new Error(`${invalidUsers.length} legacy staff account(s) use unsupported roles. Update those accounts before importing.`);
}
const knownEmails = new Set((profiles || []).map(profile => profile.email.toLowerCase()));
const duplicates = importedStaff.filter(user => knownEmails.has(String(user.email).toLowerCase()));
if (duplicates.length) {
  throw new Error(`${duplicates.length} legacy staff email(s) already exist in Supabase. Resolve duplicate accounts before importing.`);
}

console.log(`${dryRun ? 'Dry run' : 'Importing'} SQLite data from ${databasePath}`);
console.log(`Stations: ${oldStations.length}; records: ${oldRecords.length}; audit entries: ${oldAudit.length}; legacy staff accounts: ${importedStaff.length}`);
console.log('Legacy password hashes cannot be reused. Imported staff accounts will be inactive until an administrator resets each password and reactivates the account.');
if (dryRun) {
  console.log('No changes made. Review the counts, then rerun with CONFIRM_SUPABASE_IMPORT=YES to apply the import.');
  process.exit(0);
}

const { error: markerError } = await supabase.from('legacy_imports').insert({ source: migrationKey, status: 'running' });
if (markerError) throw markerError;

const targetStationIds = new Set(currentStations.map(station => station.id));
for (const station of oldStations) {
  const id = sourceToTarget.get(station.id);
  const current = currentStations.find(item => item.id === id);
  const state = stateByOldId.get(station.id);
  const settings = state.settings;
  if (current) {
    const { error } = await supabase.from('stations').update({
      name: settings.station || station.name,
      currency: settings.currency || station.currency || 'USD',
      tolerance: Number(settings.tolerance ?? station.tolerance) || 150
    }).eq('id', id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('stations').insert({
      id, name: settings.station || station.name,
      currency: settings.currency || station.currency || 'USD',
      tolerance: Number(settings.tolerance ?? station.tolerance) || 150,
      active: Boolean(station.active)
    });
    if (error) throw error;
  }
  targetStationIds.add(id);
  const { error: stateError } = await supabase.from('station_data').upsert({
    station_id: id, version: 1, data: state
  });
  if (stateError) throw stateError;
}

const staffStations = new Map(oldStations.map(station => [station.id, sourceToTarget.get(station.id)]));
for (const oldUser of importedStaff) {
  const role = oldUser.role;
  let stationId = staffStations.get(oldUser.station_id) || sourceToTarget.get(firstOldStationId);
  if (!targetStationIds.has(stationId)) stationId = sourceToTarget.get(firstOldStationId);
  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email: oldUser.email,
    password: randomBytes(32).toString('base64url'),
    email_confirm: true
  });
  if (createError) throw createError;
  const { error: insertError } = await supabase.from('profiles').insert({
    id: created.user.id, name: oldUser.name, email: oldUser.email.toLowerCase(),
    role, active: false, station_id: stationId
  });
  if (insertError) throw insertError;
}

const { data: adminProfile, error: adminError } = await supabase.from('profiles')
  .select('id,name').eq('role', 'System Administrator').eq('active', true).limit(1).single();
if (adminError) throw adminError;
const { error: auditError } = await supabase.from('platform_audit').insert({
  user_id: adminProfile.id,
  user_name: adminProfile.name,
  event: `Legacy SQLite data imported · ${oldStations.length} station(s), ${oldRecords.length} records, ${importedStaff.length} inactive staff account(s)`
});
if (auditError) throw auditError;
const { error: completeError } = await supabase.from('legacy_imports')
  .update({ status: 'complete', completed_at: new Date().toISOString() }).eq('source', migrationKey);
if (completeError) throw completeError;
console.log('Import completed. Review station data and reset each imported staff password before activating those accounts.');
