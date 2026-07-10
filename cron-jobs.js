const { FacebookService } = require("./services/facebookservice/facebookservice")
const { RefeshFaceBookAccessTokenJob } = require("./services/facebookservice/jobs/refreshFBTokenJob")

class CronJobs {
    static async start() {
        // Example Cron Jobs
        await FacebookService.getInstance().queueJob(new RefeshFaceBookAccessTokenJob(), undefined, {
            repeat: {
                every: 1 * 24 * 60 * 60 * 1000
            }
        });
    }
}

module.exports = { CronJobs };
