"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const organization_1 = __importDefault(require("./organization"));
const client_1 = __importDefault(require("./client"));
const request_1 = __importDefault(require("./request"));
const webhook_1 = __importDefault(require("./webhook"));
const router = (0, express_1.Router)();
router.use('/organizations', organization_1.default);
router.use('/clients', client_1.default);
router.use('/requests', request_1.default);
router.use('/webhooks', webhook_1.default);
exports.default = router;
//# sourceMappingURL=index.js.map