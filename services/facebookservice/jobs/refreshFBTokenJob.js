const { logger } = require("../../../src/config/logger");
const { BaseJob } = require("../../base/basejob");
const { ConnectionFilter } = require("../../../src/filters/connectionfilter");
const { getSavedConnection, updateConnection, deleteConnection } = require('../../../src/dbhelper/connectiondao');
const { subscribeAllPagesToLeadgen } = require("../../../src/services/appservice");
const axios = require("axios");

class RefeshFaceBookAccessTokenJob extends BaseJob {
    constructor(appInstanceId) {
        super();
        this.appInstanceId = appInstanceId;
    }

    completed(job) {}
    failed(job) {}

    async handle(job) {
        const now = Date.now();
        const expireBefore = now + (25 * 60 * 60 * 1000);
        const connectionFilter = new ConnectionFilter();
        connectionFilter.accessTokenExpiryTime =  { from: now, to: expireBefore }
        const connections = await getSavedConnection(connectionFilter);

        for (const conn of connections) {
            try {
                if (!conn.access_token) continue;

                // Optional: refresh only if expiring soon (48 hrs)
                if (conn.access_token_expiry_time && conn.access_token_expiry_time > Date.now() + (25 * 60 * 60 * 1000)) {
                    continue;
                }

                const response = await axios.get(
                    `${process.env.FB_BASE_URL}/oauth/access_token`,
                    {
                        params: {
                            grant_type: "fb_exchange_token",
                            client_id: process.env.APP_CLIENT_ID,
                            client_secret: process.env.APP_CLIENT_SECRET,
                            fb_exchange_token: conn.access_token
                        }
                    }
                );

                const newAccessToken = response.data.access_token;
                const expiresIn = 52 * 24 *  60 * 60 * 1000;

                const filter = new ConnectionFilter();
                filter.appInstanceIdArray = [conn.app_instance_id];

                await updateConnection(filter, {
                    access_token: newAccessToken,
                    access_token_expiry_time: Date.now() + (expiresIn * 1000),
                    update_date: Date.now()
                });
                logger.info(`Refreshed Facebook access token for appInstanceId: ${conn.app_instance_id}`);

            } catch (err) {
                let filter = new ConnectionFilter();
                filter.appInstanceIdArray = [conn.app_instance_id];
                await deleteConnection(filter)
                logger.error("Error in RefeshFaceBookAccessTokenJob:", err?.response?.data?.error?.message || err?.response?.data ||  err  );
            }
        }
    }
}

module.exports = { RefeshFaceBookAccessTokenJob };
