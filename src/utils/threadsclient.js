const axios = require('axios');
const { getSavedConnection, updateConnection } = require('../dbhelper/connectiondao');
const { ConnectionFilter } = require('../filters/connectionfilter');
const { logger } = require('../config/logger');

const threadsClient = axios.create({
  baseURL: 'https://graph.threads.net/v1.0'
});

// Request interceptor to dynamically inject the current token
threadsClient.interceptors.request.use(
  async (config) => {
    if (config.context && config.context.app_instance_id) {
      try {
        let filter = new ConnectionFilter();
        filter.appInstanceIdArray = [config.context.app_instance_id];
        let connectionResult = await getSavedConnection(filter);
        if (connectionResult && connectionResult.length > 0) {
          const token = connectionResult[0].access_token;
          if (token) {
            config.headers['Authorization'] = `Bearer ${token}`;
            if (!config.params) {
              config.params = {};
            }
            config.params.access_token = token;
          }
        }
      } catch (err) {
        logger.error('Error in threadsClient request interceptor while fetching token:', err);
      }
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor to catch 401 Unauthorized, refresh the token, and retry the request
threadsClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    if (error.response && error.response.status === 401 && !originalRequest._retry && originalRequest.context && originalRequest.context.app_instance_id) {
      originalRequest._retry = true;
      logger.info('threadsClient intercepted 401 response. Initiating Threads token refresh flow.');
      try {
        let filter = new ConnectionFilter();
        filter.appInstanceIdArray = [originalRequest.context.app_instance_id];
        let connectionResult = await getSavedConnection(filter);
        if (connectionResult && connectionResult.length > 0) {
          const oldToken = connectionResult[0].access_token;
          if (oldToken) {
            // Call the Threads long-lived token refresh API
            const refreshResponse = await axios.get('https://graph.threads.net/refresh_access_token', {
              params: {
                grant_type: 'th_refresh_token',
                access_token: oldToken
              }
            });

            const newAccessToken = refreshResponse.data.access_token;
            const expiresIn = refreshResponse.data.expires_in || 5183944; // defaults to ~60 days

            // Update token in DB
            await updateConnection(filter, {
              access_token: newAccessToken,
              access_token_expiry_time: Date.now() + (expiresIn * 1000),
              update_date: Date.now()
            });

            logger.info('Threads token refreshed successfully and connection updated in DB.');

            // Re-apply new token to the retried request
            originalRequest.headers['Authorization'] = `Bearer ${newAccessToken}`;
            if (!originalRequest.params) {
              originalRequest.params = {};
            }
            originalRequest.params.access_token = newAccessToken;

            // Retry request
            return threadsClient(originalRequest);
          }
        }
      } catch (refreshErr) {
        logger.error('Threads token refresh failed in response interceptor:', refreshErr.response?.data || refreshErr.message);
        return Promise.reject(refreshErr);
      }
    }
    return Promise.reject(error);
  }
);

module.exports = { threadsClient };
