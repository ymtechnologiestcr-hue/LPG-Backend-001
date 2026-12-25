import express from "express";
import {
  createBasicSafetyCheck,
  deleteBasicSafetyCheck,
  listBasicSafetyChecks,
} from "../controllers/safetyCheckController.js";

const router = express.Router();

router.get("/", listBasicSafetyChecks);
router.post("/", createBasicSafetyCheck);
router.delete("/:id", deleteBasicSafetyCheck);

export default router;
