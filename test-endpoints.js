// Fetch is native in Node 18+

async function testEndpoints() {
  const baseUrl = 'http://localhost:3000/api/v1';
  console.log('Testing Aegis AI Backend Endpoints...\n');

  const endpoints = [
    { name: 'Analytics', url: '/analytics?org_id=00000000-0000-0000-0000-000000000000', method: 'GET' },
    { name: 'Invoices', url: '/invoices?org_id=00000000-0000-0000-0000-000000000000', method: 'GET' },
    { name: 'Inbox', url: '/inbox?org_id=00000000-0000-0000-0000-000000000000', method: 'GET' },
    { name: 'Notifications', url: '/notifications?org_id=00000000-0000-0000-0000-000000000000', method: 'GET' },
    { name: 'Settings', url: '/settings/00000000-0000-0000-0000-000000000000', method: 'GET' },
    { name: 'AI Command Center', url: '/command-center/history?org_id=00000000-0000-0000-0000-000000000000', method: 'GET' }
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(`${baseUrl}${ep.url}`, { method: ep.method });
      const text = await res.text();
      console.log(`[${res.status}] ${ep.method} ${ep.url}`);
      
      if (res.status !== 200) {
        console.log(`Error Response: ${text}\n`);
      } else {
        console.log(`Success.\n`);
      }
    } catch (e) {
      console.log(`Failed to connect to ${ep.url}. Is the server running?\n`);
    }
  }
}

testEndpoints();
