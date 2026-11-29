import express from "express";
import {
	googleLogin,
	identifyAuthMethod,
	loginWithPassword,
	phoneLogin,
	requestOtpLogin,
	verifyOtpLogin,
} from "../controllers/authController.js";

const router = express.Router();
const supportDashboardOnly = (handler) => (req, res, next) => {
	req.requiredRole = "SUPPORT";
	return handler(req, res, next);
};

router.post("/google", googleLogin);
router.post("/phone", phoneLogin);
router.post("/identify", identifyAuthMethod);
router.post("/login/password", loginWithPassword);
router.post("/login/otp/request", requestOtpLogin);
router.post("/login/otp/verify", verifyOtpLogin);
router.post("/support/identify", supportDashboardOnly(identifyAuthMethod));
router.post("/support/login/password", supportDashboardOnly(loginWithPassword));
router.post("/support/login/otp/request", supportDashboardOnly(requestOtpLogin));
router.post("/support/login/otp/verify", supportDashboardOnly(verifyOtpLogin));

export default router;
