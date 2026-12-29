import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedModulesForRole } from '../lib/modulePermissions';
import { fleetEntry } from '../lib/busFleet';

const trip = { driverUserId: 2, period: 'MORNING', latitude: 17, longitude: 81, lastPingAt: new Date(0) };
const bus = { id: 1, busNumber: 'AP 01', routeName: null, route: ['Station'], driverUserId: 2,
  driverName: 'Old', phone: '', driverUser: { name: 'Assigned', driver: { phone: '123' } }, trips: [trip] };

test('Bus is limited to school administrators and honours permission denials', () => {
  for (const role of ['DIRECTOR','CHAIRMAN','PRINCIPAL','RECEPTIONIST']) {
    assert.ok(allowedModulesForRole(role, []).includes('bus'));
    assert.ok(!allowedModulesForRole(role, [{module:'bus',isAllowed:false}]).includes('bus'));
  }
  for (const role of ['PARENT','TEACHER','DRIVER','STUDENT']) {
    assert.ok(!allowedModulesForRole(role, [{module:'bus',isAllowed:true}]).includes('bus'));
  }
});

test('only the requested bus exposes a fresh fix from the assigned driver', () => {
  const item = fleetEntry(bus, 1, 1000);
  assert.deepEqual(item.location, {latitude:17,longitude:81});
  assert.equal(item.driver?.name, 'Assigned');
  assert.equal(item.validForMs, 89000);
  assert.equal(fleetEntry(bus, null, 1000).location, null);
  assert.equal(fleetEntry(bus, 3, 1000).location, null);
  assert.equal(fleetEntry(bus, 1, 90001).status, 'STALE');
  assert.equal(fleetEntry(bus, 1, 90001).location, null);
  assert.equal(fleetEntry({...bus,driverUserId:4}, 1, 1000).location, null);
  assert.equal(fleetEntry({...bus,trips:[]}, 1, 1000).status, 'IDLE');
});
