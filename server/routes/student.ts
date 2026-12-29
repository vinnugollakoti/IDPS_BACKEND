import { checkBalance, issueReceipt, ledgerError, staffWrite } from "../lib/feeLedger";
import { parsePaymentDate } from '../lib/paymentDate';
import { assignedClasses } from "../lib/teacherClassScope";
import express, {Request, Response} from "express";
import prisma from "../prisma/client";
import { resolveAuthUserId } from "../lib/authIdentity";
import { AuthRequest, auth, isExecutiveRole, isSchoolAdministratorRole } from "../middleware/auth";
import { logAudit } from "../utils/audit";
import { serverCache } from "../utils/cache";
import { matchStudentRecord } from "../utils/studentMatcher";
const router = express.Router();
import { enrolStudent } from "../lib/studentEnrolment";
router.post("/enrol", auth, enrolStudent);


type ImportParentInput = {
    name?: string | null;
    phone?: string | null;
    aadhar?: string | null;
    qualification?: string | null;
    relation?: "Father" | "Mother" | "Guardian" | null;
};

type ImportStudentInput = {
    rowNumber?: number;
    admissionno?: string | null;
    name?: string | null;
    gender?: string | null;
    dob?: string | null;
    adharnumber?: string | null;
    pincode?: string | null;
    mothertongue?: string | null;
    socialcategory?: string | null;
    bloodgroup?: string | null;
    admissiondate?: string | null;
    height?: number | string | null;
    weight?: number | string | null;
    address?: string | null;
    parents?: {
        father?: ImportParentInput | null;
        mother?: ImportParentInput | null;
    } | null;
    fatherName?: string | null;
    motherName?: string | null;
    mobileNumber?: string | null;
    fatherAadhar?: string | null;
    motherAadhar?: string | null;
    qualification?: string | null;
};

type ImportBatchResult = {
    createdStudents: number;
    createdParents: number;
    createdMothers: number;
    createdFathers: number;
    linkedParents: number;
    linkedRelations: number;
    reusedParents: number;
    skippedRows: number;
    failedRows: Array<{
        rowNumber: number;
        admissionno?: string | null;
        name?: string | null;
        step?: string;
        errors: string[];
    }>;
    createdStudentIds: number[];
};

type ImportStepTrace = {
    rowNumber: number;
    admissionno?: string | null;
    name?: string | null;
    step: "validation" | "parent" | "student" | "relation" | "transaction";
    message: string;
};

const normalizeText = (value?: string | null) => {
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    return text.length ? text : "";
};

const normalizeDigits = (value?: string | number | null) => {
    if (value === null || value === undefined) {
        return "";
    }
    return String(value).replace(/\D+/g, "");
};

const normalizeGender = (value?: string | null) => {
    const text = normalizeText(value).toUpperCase();
    if (["M", "MALE", "BOY"].includes(text)) return "MALE";
    if (["F", "FEMALE", "GIRL"].includes(text)) return "FEMALE";
    return null;
};

const normalizeMotherTongue = (value?: string | null) => {
    const text = normalizeText(value).toUpperCase().replace(/[^A-Z]/g, "");
    if (!text) return null;
    if (["TELUGU"].includes(text)) return "TELUGU";
    if (["URDU", "URGU"].includes(text)) return "URGU";
    if (["ENGLISH"].includes(text)) return "ENGLISH";
    return null;
};

const normalizeSocialCategory = (value?: string | null) => {
    const text = normalizeText(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!text) return null;
    if (["OC", "GENERAL", "OPENCATEGORY"].includes(text)) return "OC";
    if (["BCA", "BCA"].includes(text)) return "BC_A";
    if (["BCB"].includes(text)) return "BC_B";
    if (["BCC"].includes(text)) return "BC_C";
    if (["BCD"].includes(text)) return "BC_D";
    if (["BCE"].includes(text)) return "BC_E";
    if (["MBCDNC", "MBC", "MBCD"].includes(text)) return "MBC_DNC";
    if (["SC", "SCHEDULEDCASTE"].includes(text)) return "SC";
    if (["ST", "SCHEDULEDTRIBE"].includes(text)) return "ST";
    return null;
};

const normalizeBloodGroup = (value?: string | null) => {
    const text = normalizeText(value).toUpperCase().replace(/[^A-Z0-9+]/g, "");
    if (!text) return null;
    const map: Record<string, string> = {
        "A+": "A_POS",
        "A+VE": "A_POS",
        "APOS": "A_POS",
        "A-": "A_NEG",
        "A-VE": "A_NEG",
        "ANEG": "A_NEG",
        "B+": "B_POS",
        "B+VE": "B_POS",
        "BPOS": "B_POS",
        "B-": "B_NEG",
        "B-VE": "B_NEG",
        "BNEG": "B_NEG",
        "AB+": "AB_POS",
        "AB+VE": "AB_POS",
        "ABPOS": "AB_POS",
        "AB-": "AB_NEG",
        "AB-VE": "AB_NEG",
        "ABNEG": "AB_NEG",
        "O+": "O_POS",
        "O+VE": "O_POS",
        "OPOS": "O_POS",
        "O-": "O_NEG",
        "O-VE": "O_NEG",
        "ONEG": "O_NEG",
    };

    return map[text] ?? null;
};

const normalizeQualification = (value?: string | null) => {
    const text = normalizeText(value).toUpperCase().replace(/[\s.]/g, "");
    if (!text) return null;
    const map: Record<string, string> = {
        NOFORMALEDUCATION: "NO_FORMAL_EDUCATION",
        PRIMARY: "PRIMARY",
        MIDDLESCHOOL: "MIDDLE_SCHOOL",
        SECONDARY: "SECONDARY",
        HIGHERSECONDARY: "HIGHER_SECONDARY",
        DIPLOMA: "DIPLOMA",
        ITI: "ITI",
        BSC: "BSC",
        BCOM: "BCOM",
        BA: "BA",
        BTECH: "BTECH",
        BE: "BE",
        BBA: "BBA",
        BCA: "BCA",
        BDS: "BDS",
        MBBS: "MBBS",
        MSC: "MSC",
        MCOM: "MCOM",
        MA: "MA",
        MTECH: "MTECH",
        MBA: "MBA",
        MCA: "MCA",
        PHD: "PHD",
        OTHER: "OTHER",
    };
    return map[text] ?? "OTHER";
};

const parseFlexibleDate = (value?: string | null) => {
    const text = normalizeText(value);
    if (!text) return null;

    const monthMap: Record<string, number> = {
        jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
        jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
        january: 1, february: 2, march: 3, april: 4, june: 6,
        july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
    };

    // 1. Text Month Format: '10-Mar-22', '7-May-23', '27-Oct-2022', '23-Feb-2023'
    const textMonthMatch = text.match(/^(\d{1,2})[/\-. ]+([A-Za-z]+)[/\-. ]+(\d{2,4})$/);
    if (textMonthMatch) {
        const day = Number(textMonthMatch[1]);
        const mStr = textMonthMatch[2].toLowerCase();
        const month = monthMap[mStr];
        let year = Number(textMonthMatch[3]);
        if (year < 100) {
            year += year > 50 ? 1900 : 2000;
        }
        if (month) {
            const date = new Date(Date.UTC(year, month - 1, day));
            return Number.isNaN(date.getTime()) ? null : date;
        }
    }

    // 2. ISO Format: '2026-07-03'
    const isoMatch = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/);
    if (isoMatch) {
        const year = Number(isoMatch[1]);
        const month = Number(isoMatch[2]);
        const day = Number(isoMatch[3]);
        const date = new Date(Date.UTC(year, month - 1, day));
        return Number.isNaN(date.getTime()) ? null : date;
    }

    // 3. Numeric DMY / MDY: '03-07-2026', '6/11/26', '5/7/23'
    const slashMatch = text.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
    if (slashMatch) {
        const first = Number(slashMatch[1]);
        const second = Number(slashMatch[2]);
        let year = Number(slashMatch[3]);
        if (year < 100) {
            year += year > 50 ? 1900 : 2000;
        }

        let day = first;
        let month = second;
        if (first <= 12 && second > 12) {
            day = second;
            month = first;
        }
        const date = new Date(Date.UTC(year, month - 1, day));
        return Number.isNaN(date.getTime()) ? null : date;
    }

    // 4. Excel serial numbers (e.g. '46109', '44047')
    if (/^\d{4,5}$/.test(text)) {
        const serial = Number(text);
        if (serial >= 1000 && serial <= 80000) {
            const utcDays = serial - (serial > 60 ? 25569 : 25568);
            const utcMs = Math.round(utcDays * 86400 * 1000);
            const date = new Date(utcMs);
            if (!Number.isNaN(date.getTime())) {
                return date;
            }
        }
    }

    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const parseMeasurement = (value?: string | number | null) => {
    if (value === null || value === undefined) return null;
    const match = String(value).match(/\d+(?:\.\d+)?/);
    if (!match) return null;
    const numberValue = Number(match[0]);
    return Number.isFinite(numberValue) ? numberValue : null;
};

const buildImportEmail = async (seed: string, role: string, tx: any) => {
    const safeSeed = normalizeDigits(seed) || normalizeText(seed).toLowerCase().replace(/[^a-z0-9]+/g, ".");
    const base = safeSeed || `row.${Date.now()}`;
    let suffix = 0;

    while (suffix < 10) {
        const email = `${role.toLowerCase()}.${base}${suffix ? `.${suffix}` : ""}@idps.import.local`;
        const existing = await tx.user.findUnique({ where: { email } });
        if (!existing) {
            return email;
        }
        suffix += 1;
    }

    return `${role.toLowerCase()}.${base}.${Date.now()}@idps.import.local`;
};

const resolveParentType = (relation: "Father" | "Mother" | "Guardian") => {
    if (relation === "Mother") return "MOTHER";
    if (relation === "Father") return "FATHER";
    return "GUARDIAN";
};

const importParent = async (
    tx: any,
    parent: ImportParentInput | null | undefined,
    relation: "Father" | "Mother" | "Guardian",
): Promise<{ parentId: number; created: boolean; type: "MOTHER" | "FATHER" | "GUARDIAN"; matchedBy: "aadhar" | "phone" | "name" | "none" } | null> => {
    const name = normalizeText(parent?.name);
    const phone1 = normalizeDigits(parent?.phone);
    const adharnumber = normalizeDigits(parent?.aadhar);
    const qualification = normalizeQualification(parent?.qualification);
    const relationValue = relation;
    const typeValue = resolveParentType(relation);

    if (!name && !phone1 && !adharnumber) {
        return null;
    }

    const existingByAadhar = adharnumber
        ? await tx.parent.findFirst({
            where: {
                adharnumber,
                relation: relationValue,
            },
        })
        : null;
    const existingByPhone = !existingByAadhar && phone1
          ? await tx.parent.findFirst({
              where: {
                  phone1,
                  relation: relationValue,
              },
          })
          : null;
    const existingByName = !existingByAadhar && !existingByPhone
        ? await tx.parent.findFirst({
            where: {
                name: name || undefined,
                relation: relationValue,
            },
        })
        : null;

    const existing = existingByAadhar ?? existingByPhone ?? existingByName;

    if (existing) {
        const updated = await tx.parent.update({
            where: { id: existing.id },
            data: {
                name: name || existing.name,
                relation: relationValue ?? existing.relation ?? undefined,
                phone1: phone1 || existing.phone1,
                adharnumber: adharnumber || existing.adharnumber,
                qualification: qualification ?? existing.qualification ?? undefined,
            },
        });

        return {
            parentId: updated.id,
            created: false,
            type: typeValue,
            matchedBy: existingByAadhar ? "aadhar" : existingByPhone ? "phone" : "name",
        };
    }

    const gender = relationValue === "Mother" ? "FEMALE" : "MALE";
    const emailSeed = adharnumber || phone1 || name || `parent-${Date.now()}`;
    const user = await tx.user.create({
        data: {
            name: name || `Parent ${Date.now()}`,
            email: await buildImportEmail(emailSeed, "parent", tx),
            role: "PARENT",
            gender,
        },
    });

    const createdParent = await tx.parent.create({
        data: {
            name: name || user.name,
            relation: relationValue,
            phone1: phone1 || "0000000000",
            phone2: null,
            qualification,
            adharnumber: adharnumber || null,
            userId: user.id,
        },
    });

    return { parentId: createdParent.id, created: true, type: typeValue, matchedBy: "none" };
};

const normalizeImportRow = (row: ImportStudentInput, classId: number, rowNumber: number) => {
    const admissionno = normalizeText(row.admissionno) || `TEMP-${classId}-${rowNumber}`;
    const name = normalizeText(row.name);
    const gender = normalizeGender(row.gender);
    const dob = parseFlexibleDate(row.dob);
    const adharnumber = normalizeDigits(row.adharnumber);
    const pincode = normalizeDigits(row.pincode);
    const mothertongue = normalizeMotherTongue(row.mothertongue);
    const socialcategory = normalizeSocialCategory(row.socialcategory);
    const bloodgroup = normalizeBloodGroup(row.bloodgroup);
    const admissiondate = parseFlexibleDate(row.admissiondate);
    const height = parseMeasurement(row.height);
    const weight = parseMeasurement(row.weight);
    const address = normalizeText(row.address);

    const errors: string[] = [];
    if (!name) errors.push("Missing student name");
    if (!gender) errors.push("Missing or invalid gender");
    if (!classId || Number.isNaN(classId)) errors.push("Missing classId");

    const rawFatherName = normalizeText(row.parents?.father?.name ?? row.fatherName);
    const rawMotherName = normalizeText(row.parents?.mother?.name ?? row.motherName);
    
    // Explicit Father phone vs Mother phone (no cross bleed)
    const fatherPhone = normalizeDigits(row.parents?.father?.phone ?? (row as any).mobileFather ?? row.mobileNumber);
    const motherPhone = normalizeDigits(row.parents?.mother?.phone ?? (row as any).mobileMother);
    
    const fatherAadhar = normalizeDigits(row.parents?.father?.aadhar ?? row.fatherAadhar);
    const motherAadhar = normalizeDigits(row.parents?.mother?.aadhar ?? row.motherAadhar);
    const qualification = normalizeQualification(row.parents?.father?.qualification ?? row.parents?.mother?.qualification ?? row.qualification);

    const fatherName = rawFatherName || (fatherPhone || fatherAadhar ? "Father" : "");
    const motherName = rawMotherName || (motherPhone || motherAadhar ? "Mother" : "");

    return {
        rowNumber,
        admissionno,
        name,
        gender,
        dob,
        adharnumber: adharnumber || null,
        pincode: pincode || null,
        mothertongue,
        socialcategory,
        bloodgroup,
        admissiondate,
        height,
        weight,
        address: address || null,
        parents: {
            father: fatherName || fatherPhone || fatherAadhar
                ? {
                      name: fatherName || "Father",
                      phone: fatherPhone || null,
                      aadhar: fatherAadhar || null,
                      qualification: qualification ?? null,
                      relation: "Father",
                  }
                : null,
            mother: motherName || motherPhone || motherAadhar
                ? {
                      name: motherName || "Mother",
                      phone: motherPhone || null,
                      aadhar: motherAadhar || null,
                      qualification: qualification ?? null,
                      relation: "Mother",
                  }
                : null,
        },
        errors,
    };
};

const importStudentRow = async (
    row: ReturnType<typeof normalizeImportRow>,
    classId: number,
) => {
    const result: ImportBatchResult = {
        createdStudents: 0,
        createdParents: 0,
        createdMothers: 0,
        createdFathers: 0,
        linkedParents: 0,
        linkedRelations: 0,
        reusedParents: 0,
        skippedRows: 0,
        failedRows: [],
        createdStudentIds: [],
    };

    if (row.errors.length) {
        result.failedRows.push({
            rowNumber: row.rowNumber,
            admissionno: row.admissionno,
            name: row.name,
            step: "validation",
            errors: row.errors,
        });
        result.skippedRows += 1;
        return result;
    }

    try {
        console.log("[student-import] executing row", {
            rowNumber: row.rowNumber,
            admissionno: row.admissionno,
            name: row.name,
            hasFather: Boolean(row.parents?.father?.name || row.parents?.father?.phone || row.parents?.father?.aadhar),
            hasMother: Boolean(row.parents?.mother?.name || row.parents?.mother?.phone || row.parents?.mother?.aadhar),
        });

        const rowResult = await prisma.$transaction(async (tx) => {
            const identityChecks: any[] = [
                { classId, admissionno: row.admissionno },
            ];
            if (row.adharnumber) {
                // Aadhaar identifies the student across class/section changes;
                // do not create a second profile when a student is re-uploaded.
                identityChecks.push({ adharnumber: row.adharnumber });
            }
            const duplicate = await tx.student.findFirst({
                where: { OR: identityChecks },
                select: { id: true, name: true, admissionno: true, class: { select: { name: true, section: true } } },
            });

            if (duplicate) {
                const classLabel = duplicate.class ? `${duplicate.class.name} - ${duplicate.class.section}` : "another class";
                throw new Error(`Student already exists in the database: ${duplicate.name} (${classLabel}, ID ${duplicate.id}). Review the existing record instead of uploading a duplicate.`);
            }

            const parentInputs: Array<{ relation: "Father" | "Mother" | "Guardian"; payload: ImportParentInput | null | undefined }> = [
                { relation: "Father", payload: row.parents?.father as any },
                { relation: "Mother", payload: row.parents?.mother as any },
            ];

            const linkedParentIds: number[] = [];
            let createdParents = 0;
            let createdMothers = 0;
            let createdFathers = 0;
            let reusedParents = 0;

            console.log("[student-import] row start", {
                rowNumber: row.rowNumber,
                admissionno: row.admissionno,
                name: row.name,
                classId,
            });

            for (const parentInput of parentInputs) {
                const hasParentData =
                    normalizeText(parentInput.payload?.name) ||
                    normalizeDigits(parentInput.payload?.phone) ||
                    normalizeDigits(parentInput.payload?.aadhar);

                if (!hasParentData) {
                    console.log("[student-import] parent skipped (no data)", {
                        rowNumber: row.rowNumber,
                        relation: parentInput.relation,
                    });
                    continue;
                }

                const parentResult = await importParent(tx, parentInput.payload, parentInput.relation);
                if (!parentResult) {
                    throw new Error(`Failed to create or reuse ${parentInput.relation.toLowerCase()} parent`);
                }

                linkedParentIds.push(parentResult.parentId);
                if (parentResult.created) {
                    createdParents += 1;
                    if (parentResult.type === "MOTHER") createdMothers += 1;
                    if (parentResult.type === "FATHER") createdFathers += 1;
                } else {
                    reusedParents += 1;
                }

                console.log("[student-import] parent resolved", {
                    rowNumber: row.rowNumber,
                    relation: parentInput.relation,
                    parentId: parentResult.parentId,
                    created: parentResult.created,
                    matchedBy: parentResult.matchedBy,
                });
            }

            const student = await tx.student.create({
                data: {
                    admissionno: row.admissionno,
                    name: row.name,
                    gender: (row.gender as any) || "MALE",
                    dob: row.dob ?? undefined,
                    adharnumber: row.adharnumber || undefined,
                    pincode: row.pincode || undefined,
                    mothertongue: (row.mothertongue as any) ?? undefined,
                    socialcategory: (row.socialcategory as any) ?? undefined,
                    bloodgroup: (row.bloodgroup as any) ?? undefined,
                    admissiondate: row.admissiondate ?? undefined,
                    height: row.height ?? undefined,
                    weight: row.weight ?? undefined,
                    address: row.address ?? undefined,
                    classId,
                },
            });
            await tx.student.update({ where: { id: student.id }, data: { studentCode: `S-${String(student.id).padStart(3, '0')}` } });

            console.log("[student-import] student created", {
                rowNumber: row.rowNumber,
                studentId: student.id,
                admissionno: row.admissionno,
            });

            const uniqueParentIds = [...new Set(linkedParentIds)];
            if (uniqueParentIds.length) {
                const relationResult = await tx.parentStudent.createMany({
                    data: uniqueParentIds.map((parentId) => ({
                        parentId,
                        studentId: student.id,
                    })),
                    skipDuplicates: true,
                });
                if (relationResult.count !== uniqueParentIds.length) {
                    console.log("[student-import] some parent relations were skipped or already existed", {
                        rowNumber: row.rowNumber,
                        studentId: student.id,
                        attempted: uniqueParentIds.length,
                        created: relationResult.count,
                    });
                }
                console.log("[student-import] relations linked", {
                    rowNumber: row.rowNumber,
                    studentId: student.id,
                    parentIds: uniqueParentIds,
                    created: relationResult.count,
                });
            } else {
                console.log("[student-import] no parents linked", {
                    rowNumber: row.rowNumber,
                    studentId: student.id,
                });
            }

            return {
                createdStudents: 1,
                createdParents,
                createdMothers,
                createdFathers,
                linkedParents: uniqueParentIds.length,
                linkedRelations: uniqueParentIds.length,
                reusedParents,
                studentId: student.id,
                parentIds: uniqueParentIds,
            };
        });

        result.createdStudents = rowResult.createdStudents;
        result.createdParents = rowResult.createdParents;
        result.createdMothers = rowResult.createdMothers;
        result.createdFathers = rowResult.createdFathers;
        result.linkedParents = rowResult.linkedParents;
        result.linkedRelations = rowResult.linkedRelations;
        result.reusedParents = rowResult.reusedParents;
        result.createdStudentIds.push(rowResult.studentId);
        return result;
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unexpected database error while importing this row";
        console.log("[student-import] row failed", {
            rowNumber: row.rowNumber,
            admissionno: row.admissionno,
            name: row.name,
            error: message,
        });
        result.failedRows.push({
            rowNumber: row.rowNumber,
            admissionno: row.admissionno,
            name: row.name,
            step: "transaction",
            errors: [message],
        });
        result.skippedRows += 1;
        return result;
    }
};


async function handleStudentBatchImport(req: AuthRequest, res: Response) {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can import students" });
    }
    try {
        const classId = Number(req.body.classId);
        const rows = Array.isArray(req.body.rows) ? req.body.rows as ImportStudentInput[] : [];
        if (!Number.isSafeInteger(classId) || classId <= 0) {
            return res.status(400).json({ message: "Valid classId is required" });
        }
        if (!rows.length) return res.status(400).json({ message: "No rows received for import" });
        const classExists = await prisma.class.findUnique({
            where: { id: classId },
            select: { id: true, name: true, section: true },
        });
        if (!classExists) return res.status(404).json({ message: "Class not found for the provided classId" });

        const summary: ImportBatchResult = {
            createdStudents: 0, createdParents: 0, createdMothers: 0, createdFathers: 0,
            linkedParents: 0, linkedRelations: 0, reusedParents: 0, skippedRows: 0,
            failedRows: [], createdStudentIds: [],
        };
        const stepTrace: ImportStepTrace[] = [];
        const normalizedRows = rows.map((row, index) =>
            normalizeImportRow(row, classId, Number(row.rowNumber ?? index + 1)));
        for (const row of normalizedRows) {
            const result = await importStudentRow(row, classId);
            summary.createdStudents += result.createdStudents;
            summary.createdParents += result.createdParents;
            summary.createdMothers += result.createdMothers;
            summary.createdFathers += result.createdFathers;
            summary.linkedParents += result.linkedParents;
            summary.linkedRelations += result.linkedRelations;
            summary.reusedParents += result.reusedParents;
            summary.skippedRows += result.skippedRows;
            summary.failedRows.push(...result.failedRows);
            summary.createdStudentIds.push(...result.createdStudentIds);
            for (const failedRow of result.failedRows) {
                stepTrace.push({
                    rowNumber: failedRow.rowNumber,
                    admissionno: failedRow.admissionno ?? null,
                    name: failedRow.name ?? null,
                    step: (failedRow.step as ImportStepTrace["step"]) ?? "transaction",
                    message: failedRow.errors.join(" | "),
                });
            }
        }
        void serverCache.clear();
        return res.json({
            message: "Import completed",
            data: { classId, className: `${classExists.name}-${classExists.section}`, ...summary, stepTrace },
        });
    } catch (err) {
        console.error("Student batch import failed:", err);
        return res.status(500).json({ message: "Failed to import student data" });
    }
}

router.post("/bulk-import-students", auth, handleStudentBatchImport);
router.post("/bulk-ingest-portal", auth, handleStudentBatchImport);

router.get("/qr-export-list", auth, async (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can export student QRs" });
    }
    try {
        const students = await prisma.student.findMany({
            select: {
                id: true,
                name: true,
                studentCode: true,
                admissionno: true,
                adharnumber: true,
                classId: true,
                class: {
                    select: {
                        id: true,
                        name: true,
                        section: true,
                    },
                },
            },
            orderBy: [
                { class: { name: 'asc' } },
                { class: { section: 'asc' } },
                { name: 'asc' },
            ],
        });

        return res.json({
            message: "Fetched students for QR export",
            data: students,
        });
    } catch (err: any) {
        console.error("Error fetching students for QR export:", err);
        return res.status(500).json({ message: "Failed to fetch students for QR export", error: err?.message });
    }
});

router.get("/fee/students-for-matching", auth, async (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can access fee matching data" });
    }
    try {
        const classId = req.query.classId ? Number(req.query.classId) : undefined;
        const where: any = {};
        if (classId && Number.isInteger(classId) && classId > 0) {
            where.classId = classId;
        }

        const students = await prisma.student.findMany({
            where,
            select: {
                id: true,
                name: true,
                studentCode: true,
                admissionno: true,
                adharnumber: true,
                gender: true,
                dob: true,
                classId: true,
                address: true,
                class: {
                    select: {
                        id: true,
                        name: true,
                        section: true,
                    },
                },
                parents: {
                    select: {
                        parent: {
                            select: {
                                id: true,
                                name: true,
                                relation: true,
                                phone1: true,
                                phone2: true,
                            },
                        },
                    },
                },
                feeDetails: {
                    select: {
                        id: true,
                        type: true,
                        title: true,
                        total: true,
                        academicYear: true,
                        payments: {
                            select: {
                                id: true,
                                amount: true,
                                method: true,
                                status: true,
                                screenshot: true,
                                createdAt: true,
                            },
                        },
                    },
                },
            },
            orderBy: [
                { classId: "asc" },
                { name: "asc" },
            ],
        });

        return res.json({ message: "Fetched students for fee matching", data: students });
    } catch (err: any) {
        console.error("Error fetching students for fee matching:", err);
        return res.status(500).json({ message: "Failed to fetch students for fee matching", error: err?.message });
    }
});

router.post("/fee/bulk-ingest-portal", auth, async (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can import fees" });
    }
    try {
        const academicYear = typeof req.body.academicYear === "string" && req.body.academicYear.trim()
            ? req.body.academicYear.trim()
            : "2026-2027";
        const targetClassId = req.body.classId ? Number(req.body.classId) : null;
        if (!validAcademicYear(academicYear) || (targetClassId !== null && (!Number.isSafeInteger(targetClassId) || targetClassId <= 0)))
            return res.status(400).json({message:"Invalid academic year or class."});
        const items = Array.isArray(req.body.items) ? req.body.items : [];

        if (!items.length) {
            return res.status(400).json({ message: "No fee items provided for ingestion" });
        }

        const candidateStudents = await prisma.student.findMany({
            where: targetClassId ? { classId: targetClassId } : {},
            select: {
                id: true,
                name: true,
                admissionno: true,
                classId: true,
                address: true,
                parents: {
                    select: {
                        parent: {
                            select: {
                                id: true,
                                name: true,
                                relation: true,
                                phone1: true,
                                phone2: true,
                            },
                        },
                    },
                },
            },
        });

        const results = {
            academicYear,
            totalAttempted: items.length,
            matchedCount: 0,
            unmatchedCount: 0,
            feesUpserted: 0,
            paymentsRecorded: 0,
            matchedRecords: [] as any[],
            unmatchedRecords: [] as any[],
        };

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
                let matchedStudent: any = null;
                let matchMethod = "MANUAL";
                let confidence = 1.0;

                if (item.studentId != null && item.studentId !== "") {
                    matchedStudent = candidateStudents.find(s => s.id === Number(item.studentId)) ?? null;
                } else {
                    const matchRes = matchStudentRecord(
                        item.studentName || item.excelStudentName,
                        item.parentContact || item.excelParentPhone,
                        candidateStudents as any
                    );
                    if (matchRes.student) {
                        matchedStudent = matchRes.student;
                        matchMethod = matchRes.method;
                        confidence = matchRes.confidence;
                    }
                }

                if (!matchedStudent) {
                    results.unmatchedCount++;
                    results.unmatchedRecords.push({
                        rowNumber: i + 1,
                        excelStudentName: item.studentName || item.excelStudentName,
                        excelParentPhone: item.parentContact || item.excelParentPhone,
                        reason: "No matching student record found in database for the selected class/school.",
                    });
                    continue;
                }

            const studentId = matchedStudent.id;
            const receiptStr = item.receiptNo ? String(item.receiptNo).trim() : "";
            const feesProcessed: string[] = [];
            let rowFeesUpserted = 0;
            let rowPaymentsRecorded = 0;

            try {
                await prisma.$transaction(async (tx) => {
                const touched = new Set<number>();
                const importedAmount = (value: unknown) => {
                    if (value == null || value === "" || value === 0 || (typeof value === "string" && /^0+(\.0{1,2})?$/.test(value.trim()))) return 0;
                    const amount = parsePositiveMoney(value);
                    if (amount === null) throw ledgerError("Invalid imported amount. Check the amount and decimal places.");
                    return amount;
                };
                const syncPayment = async (feeId: number, amount: number, note: string, receipt: string) => {
                    // The source is a term total, not an instruction to adjust a staff payment.
                    const slot = note.split(" | ")[0];
                    const importKey = JSON.stringify([feeId, slot, receipt]);
                    const screenshot = receipt ? `${note} | Receipt: ${receipt}` : note;
                    const payments = await tx.payment.findMany({where:{feeId}});
                    const matches = payments.filter(p => p.importKey === importKey ||
                        (!p.importKey && p.verifiedById === null && p.screenshot === screenshot));
                    if (matches.length) {
                        const previous = matches[0];
                        if (matches.length !== 1 || previous.status !== "SUCCESS" || !previous.amount.eq(amount))
                            throw ledgerError("Conflicting imported receipt for " + slot + ". Review the ledger first.");
                        return;
                    }
                    if (payments.some(p => p.screenshot?.split(" | ")[0] === slot ||
                        p.importKey?.startsWith(JSON.stringify([feeId,slot]).slice(0,-1) + ",")))
                        throw ledgerError("Existing term has a different receipt or route. Reconcile " + slot + " before importing.");
                    await checkBalance(tx, feeId, amount);
                    const created = await tx.payment.create({data:{
                        feeId, amount, method:"CASH", status:"SUCCESS", screenshot, importKey, verifiedAt:new Date(),
                    }});
                    await issueReceipt(tx, created);
                    rowPaymentsRecorded++;
                };

                // A. TUITION FEE
                const tuitionTotal = importedAmount(item.tuitionFee);
                const t1 = importedAmount(item.term1TuitionPaid);
                const t2 = importedAmount(item.term2TuitionPaid);
                const t3 = importedAmount(item.term3TuitionPaid);

                if (tuitionTotal > 0 || (t1 + t2 + t3) > 0) {
                    const finalTuitionTotal = tuitionTotal > 0 ? tuitionTotal : (t1 + t2 + t3);
                    const feeRecord = await tx.fee.upsert({
                        where: {
                            studentId_type_academicYear_categoryKey: {
                                categoryKey: "",
                                studentId,
                                type: "TUITION",
                                academicYear,
                            },
                        },
                        update: {
                            total: finalTuitionTotal,
                        },
                        create: {
                            studentId,
                            type: "TUITION",
                            academicYear,
                            title: "Tuition Fee",
                            total: finalTuitionTotal,
                        },
                    });
                    touched.add(feeRecord.id);
                    rowFeesUpserted++;
                    feesProcessed.push(`TUITION (₹${finalTuitionTotal})`);

                    if (t1 > 0) await syncPayment(feeRecord.id, t1, "Tuition Term 1", receiptStr);
                    if (t2 > 0) await syncPayment(feeRecord.id, t2, "Tuition Term 2", receiptStr);
                    if (t3 > 0) await syncPayment(feeRecord.id, t3, "Tuition Term 3", receiptStr);
                }

                // B. BUS / TRANSPORT FEE
                const transFee = importedAmount(item.transportFee);
                const transT1 = importedAmount(item.transportTerm1Paid);
                const transT2 = importedAmount(item.transportTerm2Paid);
                const place = item.place || item.transportPlace || "";

                if (transFee > 0 || (transT1 + transT2) > 0) {
                    const finalTransTotal = transFee > 0 ? transFee : (transT1 + transT2);
                    const feeRecord = await tx.fee.upsert({
                        where: {
                            studentId_type_academicYear_categoryKey: {
                                categoryKey: "",
                                studentId,
                                type: "TRANSPORT",
                                academicYear,
                            },
                        },
                        update: {
                            total: finalTransTotal,
                        },
                        create: {
                            studentId,
                            type: "TRANSPORT",
                            academicYear,
                            title: "Transport Fee",
                            total: finalTransTotal,
                        },
                    });
                    touched.add(feeRecord.id);
                    rowFeesUpserted++;
                    feesProcessed.push(`TRANSPORT (₹${finalTransTotal})`);

                    const routeNote = place ? `Route: ${place}` : "";
                    if (transT1 > 0) await syncPayment(feeRecord.id, transT1, `Transport Term 1${routeNote ? " | " + routeNote : ""}`, receiptStr);
                    if (transT2 > 0) await syncPayment(feeRecord.id, transT2, `Transport Term 2${routeNote ? " | " + routeNote : ""}`, receiptStr);
                }

                // C. BOOKS & UNIFORM FEE
                const booksFee = importedAmount(item.booksFee);
                const booksPaid = importedAmount(item.booksPaid);
                const extraUniform = importedAmount(item.extraUniform);

                if (booksFee > 0 || booksPaid > 0 || extraUniform > 0) {
                    const finalBooksTotal = (booksFee || booksPaid) + extraUniform;
                    const feeRecord = await tx.fee.upsert({
                        where: {
                            studentId_type_academicYear_categoryKey: {
                                categoryKey: "",
                                studentId,
                                type: "BOOKS_UNIFORM",
                                academicYear,
                            },
                        },
                        update: {
                            total: finalBooksTotal,
                        },
                        create: {
                            studentId,
                            type: "BOOKS_UNIFORM",
                            academicYear,
                            title: "Books & Uniform",
                            total: finalBooksTotal,
                        },
                    });
                    touched.add(feeRecord.id);
                    rowFeesUpserted++;
                    feesProcessed.push(`BOOKS_UNIFORM (₹${finalBooksTotal})`);

                    if (booksPaid > 0) {
                        await syncPayment(feeRecord.id, booksPaid, "Books & Uniform", receiptStr);
                    }
                    // EXTRA UNIFORM is a separately paid component in the source workbook.
                    // It is included in the Books & Uniform fee total, so it must also be
                    // recorded as a payment; otherwise collected totals are understated.
                    if (extraUniform > 0) {
                        await syncPayment(feeRecord.id, extraUniform, "Extra Uniform", receiptStr);
                    }
                }

                // D. REGISTRATION FEE
                const regPaid = importedAmount(item.regFeePaid);
                if (regPaid > 0) {
                    const feeRecord = await tx.fee.upsert({
                        where: {
                            studentId_type_academicYear_categoryKey: {
                                categoryKey: "",
                                studentId,
                                type: "REGISTRATION",
                                academicYear,
                            },
                        },
                        update: {
                            total: regPaid,
                        },
                        create: {
                            studentId,
                            type: "REGISTRATION",
                            academicYear,
                            title: "Admission & Registration Fee",
                            total: regPaid,
                        },
                    });
                    touched.add(feeRecord.id);
                    rowFeesUpserted++;
                    feesProcessed.push(`REGISTRATION (₹${regPaid})`);

                    await syncPayment(feeRecord.id, regPaid, "Admission & Registration Fee", receiptStr);
                }

                for (const feeId of touched) await checkBalance(tx, feeId, 0);

                // Update student address if missing and place is provided
                if (place && (!matchedStudent.address || matchedStudent.address.trim() === "")) {
                    await tx.student.update({
                        where: { id: studentId },
                        data: { address: place },
                    });
                }

                }, { maxWait: 10000, timeout: 15000 });

                results.matchedCount++;
                results.feesUpserted += rowFeesUpserted;
                results.paymentsRecorded += rowPaymentsRecorded;
                results.matchedRecords.push({
                    studentId,
                    studentName: matchedStudent.name,
                    admissionno: matchedStudent.admissionno,
                    matchMethod,
                    confidence,
                    feesProcessed,
                });
            } catch (studentErr: any) {
                results.unmatchedCount++;
                results.unmatchedRecords.push({
                    rowNumber: i + 1,
                    excelStudentName: matchedStudent.name,
                    excelParentPhone: item.parentContact || item.excelParentPhone,
                    reason: studentErr?.statusCode ? studentErr.message : "Failed to update student fee in database",
                });
            }
        }

        void serverCache.clear();
        await logAudit({
            req,
            action: "BULK_FEE_INGEST",
            tag: "FEE",
            details: `[FEE IMPORT COMPLETED] Academic year ${academicYear}. ${results.matchedCount} student row(s) updated, ${results.feesUpserted} fee record(s) processed, ${results.paymentsRecorded} new payment(s) recorded, ${results.unmatchedRecords.length} row(s) not imported. Class ID: ${targetClassId || "all"}.`,
            entityType: "Class",
            entityId: targetClassId || undefined,
        });

        return res.json({
            message: "Fee ingestion completed successfully",
            data: results,
        });
    } catch (err: any) {
        console.error("Bulk fee ingest error:", err);
        return res.status(500).json({ message: "Failed to ingest fee data", error: err?.message });
    }
});

function parseFeeType(rawType: any): "TUITION" | "TRANSPORT" | "EXAM" | "BOOKS_UNIFORM" | "REGISTRATION" | "OTHER" {
    if (!rawType) return "OTHER";
    const str = String(rawType).toUpperCase().trim();
    if (str === "TUITION" || str.includes("TUITION") || str.includes("ACADEMIC")) return "TUITION";
    if (str === "BUS" || str.includes("BUS") || str.includes("TRANSPORT")) return "TRANSPORT";
    if (str === "EXAM" || str.includes("EXAM") || str.includes("TEST")) return "EXAM";
    if (str === "BOOKS_UNIFORM" || str.includes("BOOK") || str.includes("UNIFORM")) return "BOOKS_UNIFORM";
    if (str === "REGISTRATION" || str.includes("REG") || str.includes("ADMISSION")) return "REGISTRATION";
    return "OTHER";
}

const parsePositiveMoney = (value: unknown): number | null => {
    if (typeof value !== "number" && typeof value !== "string") return null;
    if (typeof value === "string" && !/^\d+(?:\.\d{1,2})?$/.test(value.trim())) return null;
    const amount = Number(value);
    const cents = Math.round(amount * 100);
    return Number.isFinite(amount) && cents > 0 && cents <= 9999999999 && Math.abs(amount * 100 - cents) < 0.0001 ? cents / 100 : null;
};

const validAcademicYear = (value: unknown): value is string =>
    typeof value === "string" && /^\d{4}-\d{4}$/.test(value.trim());

const cleanFeeTitle = (value: string) => value.trim().replace(/\s+/g, " ");
const feeCategoryKey = (type: string, title: string) => type === "OTHER" ? cleanFeeTitle(title).toLowerCase() : "";
const defaultFeeTitle = (type: string) => type === "TRANSPORT" ? "Transport Fee" : type;

router.post("/create-fee", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message: "Unauthorized request"});
        }

        const {studentId, type, title, total, academicYear} = req.body;

        const parsedStudentId = Number(studentId);
        const parsedTotal = parsePositiveMoney(total);
        if (!Number.isInteger(parsedStudentId) || parsedStudentId <= 0 || !type || parsedTotal === null || !validAcademicYear(academicYear)) {
            return res.status(400).json({message: "Student, fee type, a positive amount (up to 2 decimals), and a valid academic year are required."});
        }
        if (!(await prisma.student.findUnique({ where: { id: parsedStudentId }, select: { id: true } }))) {
            return res.status(404).json({ message: "Student record not found." });
        }

        const feeTypeEnum = parseFeeType(type);
        const feeTitle = cleanFeeTitle(typeof title === "string" ? title : typeof type === "string" ? type : "");
        if (!feeTitle || feeTitle.length > 160) return res.status(400).json({message:"Enter a fee title of up to 160 characters."});
        const displayTitle = feeTypeEnum === "TRANSPORT" && /^bus( fee)?$/i.test(feeTitle) ? "Transport Fee" : feeTitle;
        const academicYearKey = academicYear.trim();
        const identity = {studentId:parsedStudentId, type:feeTypeEnum, academicYear:academicYearKey, categoryKey:feeCategoryKey(feeTypeEnum, displayTitle)};
        const actor = resolveAuthUserId(req.user);
        if (!actor) return res.status(401).json({message:"Invalid token payload"});
        const include = {student:true, payments:{include:{verifiedBy:{select:{id:true,name:true}}}}} as const;
        const {record:result, replay} = await prisma.$transaction(tx => staffWrite(
            tx, actor, "fee", req.body.requestId, [identity, displayTitle, parsedTotal],
            async () => {
                // Prisma upserts with nested reads may otherwise race during first creation.
                await tx.$queryRaw`SELECT id FROM "Student" WHERE id = ${parsedStudentId} FOR UPDATE`;
                return tx.fee.upsert({
                    where:{studentId_type_academicYear_categoryKey:identity},
                    create:{...identity,title:displayTitle,total:parsedTotal},
                    update:{total:{increment:parsedTotal}}, include,
                });
            },
            id => tx.fee.findUnique({where:{id},include}),
        ));
        serverCache.invalidate("get-fees");
        serverCache.invalidate("get-students");
        if (replay) return res.json({message:"Fee already saved", data:result, replay});
        const studentInfo = result.student;
        const studentNameStr = studentInfo ? `${studentInfo.name} (#${studentInfo.admissionno || studentInfo.id})` : `Student ID #${studentId}`;

        await logAudit({
            req,
            action: "CREATE_FEE",
            tag: "FEE",
            details: `[FEE ASSIGNED / INCREASED] Performed by ${req.user.name || req.user.role} (${req.user.role}). Assigned/Updated ${feeTypeEnum} fee structure "${feeTitle}" of ₹${Number(total).toLocaleString('en-IN')} (Academic Year: ${academicYear}) for student ${studentNameStr}.`,
            entityType: "Fee",
            entityId: result.id,
        });

        return res.json({message: "Fee bill saved successfully", data: result});

    } catch (error: any) {
        if (error.statusCode) return res.status(error.statusCode).json({message:error.message});
        return res.status(500).json({message:"Could not create fee bill."});
    }
});

router.post("/create-class-fee", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({ message: "Unauthorized request" });
        }

        const { classId, type, title, total, academicYear } = req.body;

        const parsedClassId = Number(classId);
        const parsedTotal = parsePositiveMoney(total);
        if (!Number.isInteger(parsedClassId) || parsedClassId <= 0 || !type || parsedTotal === null || !validAcademicYear(academicYear)) {
            return res.status(400).json({ message: "Class, fee type, a positive amount (up to 2 decimals), and a valid academic year are required." });
        }
        if (!(await prisma.class.findUnique({ where: { id: parsedClassId }, select: { id: true } }))) {
            return res.status(404).json({ message: "Class record not found." });
        }

        const feeTypeEnum = parseFeeType(type);
        const feeTitle = cleanFeeTitle(typeof title === "string" ? title : typeof type === "string" ? type : "");
        if (!feeTitle || feeTitle.length > 160) return res.status(400).json({message:"Enter a fee title of up to 160 characters."});
        const displayTitle = feeTypeEnum === "TRANSPORT" && /^bus( fee)?$/i.test(feeTitle) ? "Transport Fee" : feeTitle;

        const students = await prisma.student.findMany({
            where: { classId: parsedClassId }
        });

        if (students.length === 0) {
            return res.status(404).json({ message: "No students enrolled in this class" });
        }

        const {count: addedCount} = await prisma.fee.createMany({
            data: students.map(student => ({studentId:student.id,title:displayTitle,type:feeTypeEnum,
                total:parsedTotal,academicYear:academicYear.trim(),categoryKey:feeCategoryKey(feeTypeEnum,displayTitle)})),
            skipDuplicates:true,
        });
        const skippedCount = students.length - addedCount;

        const classObj = await prisma.class.findUnique({
            where: { id: Number(classId) },
            select: { name: true, section: true }
        });
        const classNameStr = classObj ? `${classObj.name}-${classObj.section}` : `Class ID #${classId}`;

        await logAudit({
            req,
            action: "CREATE_CLASS_FEE",
            tag: "FEE",
            details: `[CLASS FEE APPLIED] Applied ${feeTypeEnum} fee structure "${feeTitle}" of ₹${Number(total).toLocaleString('en-IN')} (${academicYear}) to all ${addedCount} student(s) in ${classNameStr}. Total class fee increased by +₹${(Number(total) * addedCount).toLocaleString('en-IN')}.`,
            entityType: "Class",
            entityId: parsedClassId,
        });

        serverCache.invalidate("get-fees");
        serverCache.invalidate("get-students");

        return res.json({
            message: `Applied ${type} fee to ${addedCount} student(s).${skippedCount ? ` ${skippedCount} existing fee(s) were left unchanged.` : ""}`,
            addedCount,
            skippedCount
        });
    } catch (err) {
        console.log(err);
        return res.status(500).json({ message: "Error assigning fee to class, Contact developer" });
    }
})

router.post("/create-payment", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message: "Unauthorized request"});
        }

        const authUserId = resolveAuthUserId(req.user);
        if (!authUserId) {
            return res.status(401).json({ message: "Invalid token payload" });
        }

        const { feeId, feeStructureId, amount, method, status, screenshot, customReason, applyToCategory, paymentDate, date } = req.body;
        let targetFeeId = feeId || feeStructureId;

        const parsedAmount = parsePositiveMoney(amount);
        const parsedFeeId = Number(targetFeeId);
        const normalizedMethod = String(method || "CASH").toUpperCase();
        const normalizedStatus = String(status || "SUCCESS").toUpperCase();
        const effectiveDate = parsePaymentDate(paymentDate ?? date);
        if (!Number.isInteger(parsedFeeId) || parsedFeeId <= 0 || parsedAmount === null) {
            return res.status(400).json({ message: "A valid fee and a positive payment amount with at most 2 decimals are required." });
        }
        if (!["CASH", "ONLINE"].includes(normalizedMethod) || !["PENDING", "SUCCESS", "REJECTED"].includes(normalizedStatus)) {
            return res.status(400).json({ message: "Invalid payment method or status." });
        }

        let noteParts: string[] = [];
        if (applyToCategory) {
            noteParts.push(`Category: ${applyToCategory}`);
        }
        if (customReason) {
            noteParts.push(`Reason: ${customReason}`);
        }
        if (screenshot) {
            noteParts.push(`Notes: ${screenshot}`);
        }
        const noteText = noteParts.length > 0 ? noteParts.join(' | ') : undefined;

        const include = {fee:{include:{student:{select:{name:true,admissionno:true,id:true}}}},verifiedBy:{select:{id:true,name:true}}} as const;
        const verified = normalizedStatus === "SUCCESS";
        const {record:payment, replay} = await prisma.$transaction(tx => staffWrite(
            tx, authUserId, "payment", req.body.requestId,
            [parsedFeeId, parsedAmount, normalizedMethod, normalizedStatus, noteText, paymentDate ?? date],
            async () => {
                const locked = await tx.$queryRaw<{id:number}[]>`SELECT "id" FROM "Fee" WHERE "id" = ${parsedFeeId} FOR UPDATE`;
                if (!locked.length) throw ledgerError("Fee record not found.", 404);
                if (verified) await checkBalance(tx, parsedFeeId, parsedAmount);
                const created = await tx.payment.create({
                    data: {
                        feeId:parsedFeeId, amount:parsedAmount, method:normalizedMethod as "CASH" | "ONLINE",
                        status:normalizedStatus as "SUCCESS" | "PENDING" | "REJECTED", screenshot:noteText,
                        verifiedById:verified ? authUserId : null, verifiedAt:verified ? new Date() : null,
                        createdAt:effectiveDate,
                    }, include,
                });
                await issueReceipt(tx, created);
                return created;
            },
            id => tx.payment.findUnique({where:{id},include}),
        ));
        serverCache.invalidate("get-fees");
        serverCache.invalidate("get-students");
        if (replay) return res.json({message:"Payment already recorded", data:payment, replay});
        const feeWithStudent = payment.fee;
        const stName = feeWithStudent?.student ? `${feeWithStudent.student.name} (#${feeWithStudent.student.admissionno || feeWithStudent.student.id})` : `Student Fee ID #${targetFeeId}`;
        const feeCategory = feeWithStudent ? feeWithStudent.title || feeWithStudent.type : 'Fee';

        await logAudit({
            req,
            action: "CREATE_PAYMENT",
            tag: "FEE",
            details: `[FEE PAYMENT RECORDED] Performed by ${req.user.name || req.user.role} (${req.user.role}). Recorded ${normalizedMethod} ${normalizedStatus} payment of ₹${Number(amount).toLocaleString('en-IN')} towards ${feeCategory} for ${stName}. ${verified ? "Outstanding reduced by ₹" + parsedAmount.toLocaleString("en-IN") : "Outstanding unchanged"}.${noteText ? ` Notes: ${noteText}` : ''}`,
            entityType: "Payment",
            entityId: payment.id,
        });

        res.json({message: "Successfully created payment", data: payment})

    } catch(err) {
        const statusCode = Number((err as any)?.statusCode) || 500;
        return res.status(statusCode).json({message: statusCode === 500 ? "Could not record payment." : (err as Error).message})
    }
})



router.put("/update-fee/:id", auth, async(req: AuthRequest, res: Response) => {
    try {

        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message: "Unauthorized request"})
        }

        const {type, title, total, academicYear} = req.body;
        const parsedTotal = parsePositiveMoney(total);
        if (!type || parsedTotal === null || !validAcademicYear(academicYear)) {
            return res.status(400).json({message: "Fee type, a positive amount with at most 2 decimals, and a valid academic year are required."});
        }

        const feeId = Number(req.params.id);
        if (!Number.isInteger(feeId) || feeId <= 0) {
            return res.status(400).json({message: "Invalid fee id"});
        }

        if (title !== undefined && (typeof title !== "string" || !cleanFeeTitle(title) || cleanFeeTitle(title).length > 160)) {
            return res.status(400).json({message:"Enter a fee card name of up to 160 characters."});
        }
        const nextType = parseFeeType(type);
        const result = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT "id" FROM "Fee" WHERE "id" = ${feeId} FOR UPDATE`;
            const previous = await tx.fee.findUnique({where:{id:feeId}});
            if (!previous) return {error:"missing" as const};
            const paid = await tx.payment.aggregate({where:{feeId,status:"SUCCESS"},_sum:{amount:true}});
            if (parsedTotal !== Number(previous.total) && parsedTotal + 0.005 < Number(paid._sum.amount || 0)) {
                return {error:"paid" as const};
            }
            const nextTitle = cleanFeeTitle(title ?? previous.title ?? defaultFeeTitle(nextType)) || defaultFeeTitle(nextType);
            const displayTitle = nextType === "TRANSPORT" && /^bus( fee)?$/i.test(nextTitle) ? "Transport Fee" : nextTitle;
            const categoryKey = feeCategoryKey(nextType, displayTitle);
            const updatedFee = await tx.fee.update({where:{id:feeId},
                data:{type:nextType,total:parsedTotal,academicYear:academicYear.trim(),title:displayTitle,categoryKey},
                include:{student:true}});
            return {previous,updatedFee};
        });
        if (result.error === "missing") return res.status(404).json({message:"Fee card not found."});
        if (result.error === "paid") return res.status(422).json({message:"Fee total cannot be lower than payments already recorded for this fee."});
        const {previous:fee_,updatedFee} = result;

        const oldTotal = Number(fee_.total) || 0;
        const newTotal = Number(total) || 0;
        const diff = newTotal - oldTotal;
        const changeDir = diff > 0 ? `INCREASED by +₹${diff.toLocaleString('en-IN')}` : diff < 0 ? `DECREASED by -₹${Math.abs(diff).toLocaleString('en-IN')}` : 'Unchanged total';
        const stNameStr = (updatedFee as any).student ? `${(updatedFee as any).student.name} (#${(updatedFee as any).student.admissionno || (updatedFee as any).student.id})` : `Student ID #${fee_.studentId}`;

        await logAudit({
            req,
            action: "UPDATE_FEE",
            tag: "FEE",
            details: `[FEE BILL UPDATED] Updated Fee ID #${feeId} for ${stNameStr}. Name: "${fee_.title ?? fee_.type}" → "${updatedFee.title}". Type: ${nextType}, Academic Year: ${academicYear}. ${changeDir} (Previous: ₹${oldTotal.toLocaleString('en-IN')}, New: ₹${newTotal.toLocaleString('en-IN')}).`,
            entityType: "Fee",
            entityId: feeId,
        });

        serverCache.invalidate("get-fees");
        serverCache.invalidate("get-students");
        res.json({message: "Fee details updated", data: {updatedFee}});
    } catch (err: any) {
        if (err?.code === "P2002") return res.status(409).json({message:"That fee category already exists for this student and academic year. Existing cards were not merged."});
        console.error("[update-fee]", {code:err?.code});
        return res.status(500).json({message:"Could not update the fee card."});
    }
})


router.put("/update-payment/:id", auth, async(req: AuthRequest, res: Response) => {
    try {
        
        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message: "Unauthorized request"})
        }

        const authUserId = resolveAuthUserId(req.user);
        if (!authUserId) {
            return res.status(401).json({ message: "Invalid token payload" });
        }

        const {feeId, amount, method, status, screenshot} = req.body;
        const parsedAmount = parsePositiveMoney(amount);

        const paymentId = Number(req.params.id);
        if (!Number.isInteger(paymentId) || paymentId <= 0) {
            return res.status(400).json({message: "Invalid payment id"});
        }

        if (parsedAmount === null || (screenshot != null && typeof screenshot !== "string"))
            return res.status(400).json({message:"Invalid payment amount or notes."});
        const {payment_, updatedPayment} = await prisma.$transaction(async tx => {
            const row = await tx.payment.findUnique({where:{id:paymentId},select:{feeId:true}});
            if (!row) throw ledgerError("Payment not found.",404);
            await tx.$queryRaw`SELECT id FROM "Fee" WHERE id = ${row.feeId} FOR UPDATE`;
            const payment_ = await tx.payment.findUnique({where:{id:paymentId}});
            if (!payment_ || payment_.feeId !== row.feeId) throw ledgerError("Payment changed. Refresh the ledger.",409);
            if (feeId != null && Number(feeId) !== row.feeId)
                throw ledgerError("A payment cannot be moved to another fee record.",400);
            const nextMethod = String(method ?? payment_.method).toUpperCase();
            const nextStatus = String(status ?? payment_.status).toUpperCase();
            if (!["CASH","ONLINE"].includes(nextMethod) || !["SUCCESS","PENDING","REJECTED"].includes(nextStatus))
                throw ledgerError("Invalid payment method or status.",400);
            if (payment_.amount.eq(parsedAmount) && payment_.method === nextMethod && payment_.status === nextStatus
                && (screenshot === undefined || payment_.screenshot === screenshot))
                return {payment_, updatedPayment:payment_};
            const verified = nextStatus === "SUCCESS";
            if (verified) await checkBalance(tx, row.feeId, parsedAmount, paymentId);
            // Keep an unversioned legacy receipt before issuing a corrected one.
            if (payment_.status === "SUCCESS" && !await tx.feeReceipt.findFirst({
                where:{paymentId},select:{revision:true},
            })) await issueReceipt(tx, payment_, true);
            const updatedPayment = await tx.payment.update({
                where:{id:paymentId},
                data:{amount:parsedAmount, method:nextMethod as "CASH" | "ONLINE",
                    status:nextStatus as "SUCCESS" | "PENDING" | "REJECTED", screenshot,
                    verifiedById:verified ? authUserId : null, verifiedAt:verified ? new Date() : null},
                include:{fee:true,verifiedBy:{select:{id:true,name:true}}},
            });
            await issueReceipt(tx, updatedPayment);
            return {payment_, updatedPayment};
        });
        serverCache.invalidate("get-fees");
        serverCache.invalidate("get-students");
        if (payment_ === updatedPayment) return res.json({message:"Payment unchanged", data:updatedPayment});

        const oldAmt = Number(payment_.amount) || 0;
        const newAmt = Number(amount) || 0;
        const amtDiff = newAmt - oldAmt;
        const amtChangeStr = amtDiff > 0 ? `amount INCREASED by +₹${amtDiff.toLocaleString('en-IN')}` : amtDiff < 0 ? `amount DECREASED by -₹${Math.abs(amtDiff).toLocaleString('en-IN')}` : 'amount unchanged';

        await logAudit({
            req,
            action: "UPDATE_PAYMENT",
            tag: "FEE",
            details: `[FEE PAYMENT UPDATED] Performed by ${req.user.name || req.user.role} (${req.user.role}). Updated Payment ID #${paymentId} for Fee ID #${feeId || payment_.feeId}. Payment ${amtChangeStr} (Previous: ₹${oldAmt.toLocaleString('en-IN')}, New: ₹${newAmt.toLocaleString('en-IN')}). Method: ${updatedPayment.method}, Status: ${payment_.status} → ${updatedPayment.status}.`,
            entityType: "Payment",
            entityId: paymentId,
        });

        res.json({message: "Payment details updated successfully", data: updatedPayment});
    } catch (err) {
        if ((err as any)?.statusCode) return res.status((err as any).statusCode).json({message:(err as Error).message});
        return res.status(500).json({message:"Could not update the payment."});
    }
})


// Deliberately limited to school executives: removing a student also removes their
// non-financial school records. Recorded payments must be retained and block deletion.
router.delete("/:id", auth, async (req: AuthRequest, res: Response) => {
    if (!isSchoolAdministratorRole(req.user?.role)) {
        return res.status(403).json({ message: "Only authorized school administrators can delete students" });
    }

    const studentId = Number(req.params.id);
    const confirmationName = req.body?.confirmationName;
    if (!Number.isSafeInteger(studentId) || studentId <= 0 || typeof confirmationName !== "string" || !confirmationName.trim()) {
        return res.status(400).json({ message: "A valid student ID and confirmation name are required" });
    }

    try {
        const result = await prisma.$transaction(async (tx) => {
            const student = await tx.student.findUnique({
                where: { id: studentId },
                select: { id: true, name: true, studentCode: true, classId: true }
            });
            if (!student) return { status: "missing" as const };
            if (student.name.trim() !== confirmationName.trim()) return { status: "mismatch" as const };

            // A paid fee is a financial record, not disposable enrollment data.
            const payments = await tx.payment.count({ where: { fee: { studentId } } });
            if (payments > 0) return { status: "has-payments" as const };

            await tx.reportCard.deleteMany({ where: { studentId } });
            await tx.studentFeedback.deleteMany({ where: { studentId } });
            await tx.leaveRequest.deleteMany({ where: { studentId } });
            await tx.parentStudent.deleteMany({ where: { studentId } });
            await tx.mark.deleteMany({ where: { studentId } });
            await tx.attendance.deleteMany({ where: { studentId } });
            await tx.fee.deleteMany({ where: { studentId } });
            await tx.student.delete({ where: { id: studentId } });
            return { status: "deleted" as const, student };
        }, { isolationLevel: "Serializable" });

        if (result.status === "missing") return res.status(404).json({ message: "Student not found" });
        if (result.status === "mismatch") return res.status(400).json({ message: "Confirmation name does not match this student" });
        if (result.status === "has-payments") return res.status(409).json({ message: "This student has recorded payments. Their financial history must be retained; deletion is blocked." });

        void serverCache.clear();
        void logAudit({
            req,
            action: "DELETE_STUDENT",
            tag: "STUDENT",
            details: `Deleted student ${result.student.name} (${result.student.studentCode || result.student.id}) from class #${result.student.classId}; no payment history existed`,
            entityType: "Student",
            entityId: result.student.id,
        });
        return res.json({ message: "Student deleted successfully", studentId });
    } catch (error) {
        console.error("Error deleting student:", error);
        return res.status(500).json({ message: "Could not delete this student. No records were changed." });
    }
});

router.get("/get-student-details-master/:id", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role) && req.user.role !== "PARENT" && req.user.role !== "TEACHER" && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message: "Unauthorized request"})
        }

        const studentId = Number(req.params.id);
        if (!Number.isFinite(studentId) || studentId <= 0) {
            return res.status(400).json({message: "Invalid student id"});
        }

        const authUserId = resolveAuthUserId(req.user) ?? -1;
        const limited = req.user.role === "TEACHER" || req.user.role === "PARENT";
        const student: any = await prisma.student.findFirst({
            where: {id: studentId, ...(req.user.role === "TEACHER" ? {class: assignedClasses(authUserId)} : req.user.role === "PARENT" ? {parents:{some:{parent:{userId:authUserId}}}} : {})},
            include: {
                class: {
                    include: {
                        teacher: {
                            select: {id:true,name:true,phone:true}
                        }
                    }
                },
                bus: true,
                parents: {
                    include: {
                        parent: {
                            include: {
                                ...(req.user.role === "TEACHER" ? { _count: { select: { students: { where: { student: {class:{NOT: assignedClasses(authUserId)}} } } } } } : {}),
                                user: { select: { id: true, name: true, email: true, gender: true, photoUrl: true } }
                            }
                        }
                    }
                },
                ...(req.user.role === "TEACHER" ? {} : { feeDetails: {
                    include: {
                        payments: {
                            include: {
                                verifiedBy: { select: { id: true, name: true, email: true, role: true } }
                            }
                        }
                    }
                } }),

                attendances: {
                    orderBy: { createdAt: "desc" },
                    take: 120,
                    include: {
                        session: { select: { id: true, date: true, classId: true } }
                    }
                },

                marks: {
                    ...(req.user.role === "PARENT" ? { where: { exam: { isReleased: true } } } : {}),
                    include: {
                        exam: {
                            include: {
                                subject: true,
                                class: {
                                    include: {
                                        teacher: {select:{id:true,name:true}}
                                    }
                                }
                            }
                        }
                    }
                }
            }
        })

        if (!student) {
            return res.status(limited ? 403 : 404).json({message: "Student is unavailable"});
        }

        const feeSummary = req.user.role === "TEACHER" ? [] : student.feeDetails.map((fee: any) => {
            const totalPaid = fee.payments.filter((p: any) => p.status === "SUCCESS").reduce((sum: number, p: any) => sum + Number(p.amount), 0);

            return {
                ...fee,
                totalPaid,
                remaining: Number(fee.total) - totalPaid
            }
        });

        if (req.user.role === "TEACHER") {
            const { adharnumber: _studentAadhaar, ...safeStudent } = student as any;
            const safeParents = Array.isArray(safeStudent.parents)
                ? safeStudent.parents.map((link: any) => {
                    const { parent, ...safeLink } = link;
                    if (!parent) return safeLink;
                    const { adharnumber: _parentAadhaar, ...safeParent } = parent;
                    return { ...safeLink, parent: safeParent };
                })
                : [];
            return res.json({ message: "Details fetched successfully", data: { ...safeStudent, parents: safeParents, feeDetails: [] } });
        }
        res.json({message: "Details fetched successfully", data: {...student, feeDetails: feeSummary}})
    } catch(err) {
        console.log(err)
        return res.status(400).json({message: "Error fetching the details"})
    }
})

export default router;
