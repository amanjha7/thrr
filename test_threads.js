const assert = require('assert');
const axios = require('axios');

const ConnectionDo = require('./src/models/connection');
const WebhookDetailsDo = require('./src/models/webhookdetails');
const { threadsClient } = require('./src/utils/threadsclient');
const appservice = require('./src/services/appservice');
const { TRIGGER_NAME } = require('./src/constants/appconstants');

process.env.APP_SIGNING_SECRET = 'nCF)J3O=K}E2DbHcHgM5JtCSM';
process.env.PRONNEL_HOST_URL = 'https://dev1api.pronnel.com/';

let mockConnections = [];
let mockWebhooks = [];
let axiosRequests = [];
let threadsClientRequests = [];

// Override Mongoose model methods directly to avoid any DB queries or buffering
ConnectionDo.find = function (filter) {
  return {
    exec: async function () {
      return mockConnections;
    }
  };
};

ConnectionDo.updateOne = async function (filter, toUpdateObj) {
  for (let conn of mockConnections) {
    if (toUpdateObj.$set) {
      Object.assign(conn, toUpdateObj.$set);
    } else {
      Object.assign(conn, toUpdateObj);
    }
  }
  return { nModified: mockConnections.length };
};

WebhookDetailsDo.find = function (filter) {
  return {
    exec: async function () {
      return mockWebhooks;
    }
  };
};

WebhookDetailsDo.updateOne = async function (filter, toUpdateObj) {
  return { nModified: 1 };
};

// Mock Axios globally for non-threadsClient calls (like Pronnel webhooks)
axios.post = async function (url, data, config) {
  axiosRequests.push({ method: 'POST', url, data, config });
  return { status: 200, data: { id: 'mock_insta_post_id' } };
};

// Set up Axios Mock Adapter for threadsClient to intercept all of its requests
threadsClient.defaults.adapter = async function (config) {
  threadsClientRequests.push({
    method: config.method.toUpperCase(),
    url: config.url,
    params: config.params,
    headers: config.headers,
    config: config
  });

  if (config.url === '/me' || config.url.endsWith('/me')) {
    return {
      status: 200,
      data: {
        id: 'threads_user_123',
        username: 'threads_developer_jules',
        name: 'Jules the Dev',
        threads_profile_picture_url: 'https://threads.net/avatar.png'
      },
      headers: {},
      config
    };
  }

  if (config.url === '/me/threads' || config.url === '/me/threads_publish' || config.url.startsWith('/container_')) {
    return {
      status: 200,
      data: {
        id: 'container_text_123',
        status_code: 'FINISHED'
      },
      headers: {},
      config
    };
  }

  return {
    status: 200,
    data: { id: 'mock_default_id' },
    headers: {},
    config
  };
};

// We will mock the external refresh endpoint as well
const originalAxiosGet = axios.get;
axios.get = async function (url, config) {
  axiosRequests.push({ method: 'GET', url, config });
  if (url === 'https://graph.threads.net/refresh_access_token') {
    return {
      status: 200,
      data: {
        access_token: 'refreshed_threads_token_123',
        expires_in: 3600
      }
    };
  }
  return { status: 200, data: {} };
};

axios.request = async function (config) {
  axiosRequests.push({ method: config.method ? config.method.toUpperCase() : 'POST', url: config.url, data: config.data, config });
  return { status: 200, data: { success: true } };
};

// Main test suite
async function runTests() {
  console.log('--- Starting Threads Integration Tests ---');

  // Test 1: threadsClient Request Interceptor - Token Injection
  console.log('Running Test 1: Token Injection Interceptor');
  mockConnections = [{
    _id: '507f1f77bcf86cd799439011',
    access_token: 'initial_threads_token_abc',
    type: 'threads',
    pronnel_user_id: '507f1f77bcf86cd799439012',
    org_id: '507f1f77bcf86cd799439013',
    workfolder_id: '507f1f77bcf86cd799439014',
    app_instance_id: '507f1f77bcf86cd799439011'
  }];

  threadsClientRequests = [];
  const context = { app_instance_id: '507f1f77bcf86cd799439011' };
  const testResponse = await threadsClient.get('/me', { context });

  assert.strictEqual(threadsClientRequests.length, 1, 'Should make 1 request');
  assert.strictEqual(threadsClientRequests[0].params.access_token, 'initial_threads_token_abc', 'Request interceptor should inject access token');
  assert.strictEqual(threadsClientRequests[0].headers['Authorization'], 'Bearer initial_threads_token_abc', 'Request interceptor should inject Bearer Authorization header');
  console.log('✓ Test 1 Passed: Token Injection successful.');

  // Test 2: threadsClient Response Interceptor - 401 Interception & Auto-Refresh
  console.log('Running Test 2: 401 Response Interception and Token Refresh');

  // Clear lists
  axiosRequests = [];
  threadsClientRequests = [];

  // Simulate a 401 error and trigger the response interceptor handler manually
  const mock401Error = {
    config: {
      url: '/me',
      method: 'get',
      headers: {},
      params: {},
      context: { app_instance_id: '507f1f77bcf86cd799439011' }
    },
    response: {
      status: 401
    }
  };

  const responseInterceptorErrorHandler = threadsClient.interceptors.response.handlers[0].rejected;

  // Trigger interceptor rejection handler
  const retryResponse = await responseInterceptorErrorHandler(mock401Error);

  // Assertions for Test 2
  assert.strictEqual(mockConnections[0].access_token, 'refreshed_threads_token_123', 'Access token in database should be updated to refreshed token');
  assert.strictEqual(threadsClientRequests.length, 1, 'Should retry the request');
  assert.strictEqual(threadsClientRequests[0].headers['Authorization'], 'Bearer refreshed_threads_token_123', 'Retried request should have refreshed token in headers');
  assert.strictEqual(threadsClientRequests[0].params.access_token, 'refreshed_threads_token_123', 'Retried request should have refreshed token in query params');
  console.log('✓ Test 2 Passed: 401 interception, token refresh and retry successful.');

  // Test 3: Threads Text Post Creation and Trigger Flow
  console.log('Running Test 3: Threads Text Post Creation & Webhook Triggers');
  mockConnections = [{
    _id: '507f1f77bcf86cd799439011',
    access_token: 'refreshed_threads_token_123',
    type: 'threads',
    pronnel_user_id: '507f1f77bcf86cd799439012',
    org_id: '507f1f77bcf86cd799439013',
    workfolder_id: '507f1f77bcf86cd799439014',
    app_instance_id: '507f1f77bcf86cd799439011'
  }];

  mockWebhooks = [{
    pronnel_webhook_url: '/catch/webhook/123'
  }];

  axiosRequests = [];
  threadsClientRequests = [];

  const textPostBody = {
    field_details: {
      fixed_fields: {
        caption: { field_value: 'Deploying Threads post automatically!' },
        platform: { field_value: 'threads' }
      }
    }
  };

  const posts = await appservice.processCreatePost(textPostBody, { app_instance_id: '507f1f77bcf86cd799439011' });

  // Verify calls made
  assert.strictEqual(threadsClientRequests.length, 2, 'Should make 2 requests: 1 to create container and 1 to publish');
  assert.strictEqual(threadsClientRequests[0].url, '/me/threads', 'First call should be to create container');
  assert.strictEqual(threadsClientRequests[0].params.media_type, 'TEXT', 'Media type for text post should be TEXT');
  assert.strictEqual(threadsClientRequests[0].params.text, 'Deploying Threads post automatically!', 'Text content should match');
  assert.strictEqual(threadsClientRequests[1].url, '/me/threads_publish', 'Second call should be to publish container');
  assert.strictEqual(threadsClientRequests[1].params.creation_id, 'container_text_123', 'Publish should use the created container ID');

  // Verify trigger invocation
  assert.strictEqual(axiosRequests.length, 1, 'Should call invokeWebhook (axios request) for registered webhook');
  assert.strictEqual(axiosRequests[0].url.includes('/catch/webhook/123'), true, 'Webhook URL should match registered automation url');
  assert.strictEqual(axiosRequests[0].data.event, 'post_created', 'Payload event should be post_created');
  assert.strictEqual(axiosRequests[0].data.platform, 'threads', 'Payload platform should be threads');
  console.log('✓ Test 3 Passed: Text post and webhook trigger flow successful.');

  // Test 4: Webhook Sample Fetching
  console.log('Running Test 4: Webhook Sample Payload');
  const sample = await appservice.processWebhookSample('threads_post_created');
  assert.strictEqual(sample.event, 'post_created', 'Sample event should be post_created');
  assert.strictEqual(sample.platform, 'threads', 'Sample platform should be threads');
  console.log('✓ Test 4 Passed: Webhook sample fetching successful.');

  // Test 5: Fetch User Details for Threads
  console.log('Running Test 5: Fetch User Details');
  threadsClientRequests = [];

  const userDetails = await appservice.fetchUserDetails({}, { app_instance_id: '507f1f77bcf86cd799439011' });
  assert.strictEqual(userDetails.id, 'threads_user_123', 'User details ID should match');
  assert.strictEqual(userDetails.name, 'Jules the Dev', 'User details name should match');
  assert.strictEqual(userDetails.picture.data.url, 'https://threads.net/avatar.png', 'Avatar URL should match');
  console.log('✓ Test 5 Passed: User Details fetching successful.');

  // Test 6: determineTriggerType and processWebhook for Threads webhook events
  console.log('Running Test 6: Webhook routing and event determination');
  axiosRequests = [];
  mockWebhooks = [{
    pronnel_webhook_url: '/webhook/catch/threads_event'
  }];

  const threadsWebhookPayload = {
    object: 'threads',
    entry: [
      {
        id: 'threads_user_123',
        time: 1718000000,
        changes: [
          {
            field: 'threads',
            value: {
              media_id: 'media_123',
              text: 'A thread created webhook event!'
            }
          }
        ]
      }
    ]
  };

  await appservice.processWebhook(threadsWebhookPayload, undefined);

  assert.strictEqual(axiosRequests.length, 1, 'Should invoke webhook for threads event');
  assert.strictEqual(axiosRequests[0].url.includes('/webhook/catch/threads_event'), true, 'Should forward payload to correct automation webhook URL');
  assert.deepStrictEqual(axiosRequests[0].data, threadsWebhookPayload, 'Should forward the full payload unmodified');
  console.log('✓ Test 6 Passed: Incoming webhook routing successful.');

  console.log('--- All Threads Integration Tests Passed Successfully! ---');
}

runTests().catch(err => {
  console.error('Test Suite Failed with error:', err);
  process.exit(1);
});
