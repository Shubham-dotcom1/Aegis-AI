"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const webhookController_1 = require("../controllers/webhookController");
const router = (0, express_1.Router)();
const upload = (0, multer_1.default)({ storage: multer_1.default.memoryStorage() });
// Endpoint for receiving simulated email webhook with attachment
router.post('/incoming-email', upload.single('attachment'), webhookController_1.handleIncomingEmail);
exports.default = router;
//# sourceMappingURL=webhook.js.map