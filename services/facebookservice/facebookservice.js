const { BaseService } = require("../base/baseservice");

class FacebookService extends BaseService {
    static instance;
    name = this.constructor.name;

    constructor() {
        super(FacebookService.name);
    }

    static getInstance() {
        if (!FacebookService.instance) {
            FacebookService.instance = new FacebookService();
        }
        return FacebookService.instance;
    }
}

module.exports = { FacebookService };
