import { init, addBreadcrumb, setUser, flush } from '@tracespider/sdk/node';

const dsn = process.env.TRACESPIDER_DSN;
if (!dsn) throw new Error('Set TRACESPIDER_DSN to the DSN shown in the TraceSpider dashboard.');
const client = init({ dsn, release: 'demo@1.0.0', environment: 'development', autoInstrument: false });
setUser({ id: 'demo-user' });
addBreadcrumb({ category: 'navigation', type: 'navigation', message: 'Opened /checkout', data: { url: 'https://shop.example.test/checkout' } });
addBreadcrumb({ category: 'ui.click', type: 'user', message: 'Click button#pay' });
client.setRequest({ method: 'POST', url: 'https://shop.example.test/api/checkout?token=redacted-by-server', headers: { 'content-type': 'application/json' }, data: { sku: 'WL-100', quantity: 1 } });
try {
  JSON.parse('{invalid json');
} catch (error) {
  client.captureException(error);
}
await flush();
console.log('Demo event sent. Open the dashboard to inspect its AI reproduction context.');
