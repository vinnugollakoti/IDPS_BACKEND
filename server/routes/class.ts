import { FeeType } from "../generated/prisma/client";
import { feeReminders, setExamRelease } from "../lib/parentAlerts";
import { dispatchParentAlerts } from "../lib/parentAlertDelivery";
import { resolveAuthUserId } from "../lib/authIdentity";
import express, {Request, Response} from "express";
import prisma from "../prisma/client";
import { canManageClass } from "../lib/teacherClassScope";
import { AuthRequest, auth, isExecutiveRole, isSchoolAdministratorRole, isStaffRole } from "../middleware/auth";
import { logAudit } from "../utils/audit";
import { serverCache } from "../utils/cache";
const router = express.Router();



router.post("/create-class", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role)) {
            return res.status(403).json({message : "UnAuthorized request"});
        }

        const {name, section, teacherId} = req.body;
        const className = typeof name === 'string' ? name.trim() : '';
        const sectionName = typeof section === 'string' ? section.trim() : '';
        const primaryTeacherId = teacherId === undefined || teacherId === null || teacherId === '' ? null : Number(teacherId);

        if (!className || !sectionName) {
            return res.status(400).json({message : "Class name and section name are required"});
        }
        if (primaryTeacherId !== null && (!Number.isInteger(primaryTeacherId) || primaryTeacherId <= 0)) {
            return res.status(400).json({message: "Invalid teacher ID"});
        }

        const existingClass = await prisma.class.findUnique({
            where: {
                name_section: {
                name: className,
                section: sectionName
                }
            }
        });

        if (existingClass) {
            return res.status(400).json({message: "Class already created"})
        }

        const result = await prisma.$transaction(async (tx) => {

            const teacher = await tx.class.create({
                data: {
                    name: className,
                    section: sectionName,
                    teacherId: primaryTeacherId
                }
            })

            return teacher;
        })

        // The classes endpoint is cached for the Workspace screen. Invalidate
        // it immediately so a newly-created class is visible without leaving
        // and reopening the app.
        void serverCache.clear();

        void logAudit({
            req,
            action: "CREATE_CLASS",
            tag: "CLASS",
            details: `Created Class ${className} ${sectionName}`,
            entityType: "Class",
            entityId: result.id,
        });

        res.json({message: "Class created successfully", data: result})
    } catch (err) {
        console.log(err)
        return res.status(500).json({message: "Error creating class"})
    }
});


router.post("/create-subject", auth, async (req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({message : "UnAuthorized request"});
        }

        const {name, classId} = req.body;

        if (!name || !classId) {
            return res.status(500).json({message: "You missed required inputs"});
        }

        let subject = await prisma.subject.findUnique({
            where: {name}
        })

        if (!subject) {
            subject = await prisma.subject.create ({
                data: { name }
            })
        }

        const existing = await prisma.classSubject.findUnique({
            where : {
                classId_subjectId: {
                    classId, 
                    subjectId: subject.id
                }
            }
        })

        if (existing) {
            return res.status(400).json({
                message: "Subject already existed and assigned to class"
            })
        }

        const classSubject = await prisma.classSubject.create({
            data: {
                classId,
                subjectId: subject.id
            },

            include: {
                class: true,
                subject: true
            }
        });

        res.json({message: "Subject created successfully", data: classSubject})

    } catch(err) {
        console.log(err)
        return res.status(400).json({message: "Failed to create subject."})
    }
})


router.post("/create-exam", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({message : "UnAuthorized request"});
        }

        const { exam_name, name, totalMarks, subjectId, examDate, startDate, classId, subjects } = req.body;
        const examTitle = exam_name || name;
        const eDate = examDate ? new Date(examDate) : (startDate ? new Date(startDate) : new Date());

        if (!examTitle || !classId) {
            return res.status(400).json({message : "Missing required fields: exam title and classId are required"});
        }

        if (!(await canManageClass(req.user, Number(classId)))) return res.status(403).json({message:"Class is not assigned to you"});
        // Case 1: Standard single subject exam or multiple subjects array
        const subjectsToCreate: Array<{ name: string; maxMarks: number }> = [];

        if (Array.isArray(subjects) && subjects.length > 0) {
            for (const s of subjects) {
                if (s.name && s.name.trim()) {
                    subjectsToCreate.push({
                        name: s.name.trim(),
                        maxMarks: Number(s.maxMarks) || Number(totalMarks) || 100
                    });
                }
            }
        } else if (subjectId) {
            const existingSubject = await prisma.subject.findUnique({ where: { id: Number(subjectId) } });
            if (existingSubject) {
                subjectsToCreate.push({
                    name: existingSubject.name,
                    maxMarks: Number(totalMarks) || 100
                });
            }
        }

        if (subjectsToCreate.length === 0) {
            subjectsToCreate.push({
                name: 'General',
                maxMarks: Number(totalMarks) || 100
            });
        }

        const createdExams = await prisma.$transaction(async (tx) => {
            const results = [];
            for (const item of subjectsToCreate) {
                // Ensure Subject exists
                let subjectObj = await tx.subject.findUnique({ where: { name: item.name } });
                if (!subjectObj) {
                    subjectObj = await tx.subject.create({ data: { name: item.name } });
                }

                // Ensure ClassSubject relation exists
                const classSub = await tx.classSubject.findUnique({
                    where: { classId_subjectId: { classId: Number(classId), subjectId: subjectObj.id } }
                });
                if (!classSub) {
                    await tx.classSubject.create({
                        data: { classId: Number(classId), subjectId: subjectObj.id }
                    });
                }

                // Check if exam record already exists
                const existingExam = await tx.exam.findUnique({
                    where: {
                        name_subjectId_classId: {
                            name: examTitle,
                            subjectId: subjectObj.id,
                            classId: Number(classId)
                        }
                    }
                });

                if (!existingExam) {
                    const created = await tx.exam.create({
                        data: {
                            name: examTitle,
                            totalMarks: item.maxMarks,
                            subjectId: subjectObj.id,
                            examDate: eDate,
                            classId: Number(classId)
                        },
                        include: {
                            subject: true,
                            class: true
                        }
                    });
                    results.push(created);
                } else {
                    results.push(existingExam);
                }
            }
            return results;
        });

        void serverCache.clear();

        res.json({ message: "Exam created successfully", data: createdExams });
    } catch (err) {
        console.log(err);
        return res.status(400).json({ message: "Error in creating the exam" });
    }
});
router.delete("/delete-exam", auth, async (req: AuthRequest, res: Response) => {
    if (!isSchoolAdministratorRole(req.user?.role)) {
        return res.status(403).json({ message: "Only authorized school administrators can delete exams." });
    }
    const { classId, examName, examIds, confirmationName } = req.body ?? {};
    if (!Number.isSafeInteger(classId) || classId <= 0 ||
        typeof examName !== "string" || !examName.trim() ||
        typeof confirmationName !== "string" || confirmationName.trim() !== examName.trim() ||
        !Array.isArray(examIds) || !examIds.length || examIds.length > 200 ||
        examIds.some((id: unknown) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) ||
        new Set(examIds).size !== examIds.length) {
        return res.status(400).json({ message: "Select a valid examination and type its exact name to confirm." });
    }

    try {
        const result = await prisma.$transaction(async tx => {
            const group = await tx.exam.findMany({ where: { classId, name: examName }, select: { id: true } });
            if (!group.length) return { error: "missing" as const };
            const currentIds = new Set(group.map(exam => exam.id));
            if (currentIds.size !== examIds.length || examIds.some(id => !currentIds.has(id))) {
                return { error: "changed" as const };
            }
            const linked = { examId: { in: examIds } };
            const marks = await tx.mark.deleteMany({ where: linked });
            // Report cards reference the exam and cascade when it is deleted.
            const exams = await tx.exam.deleteMany({ where: { id: { in: examIds }, classId, name: examName } });
            if (exams.count !== examIds.length) throw new Error("Exam group changed during deletion");
            return { examsDeleted: exams.count, marksDeleted: marks.count };
        }, { isolationLevel: "Serializable" });

        if (result.error === "missing") return res.status(404).json({ message: "This examination no longer exists. Refresh the examination list." });
        if (result.error === "changed") return res.status(409).json({ message: "This examination changed since it was opened. Refresh and review it before deleting." });
        serverCache.clear();
        await logAudit({ req, action: "DELETE_EXAM", tag: "EXAM", entityType: "Exam", entityId: examIds[0],
            details: `Deleted examination "${examName}" (class #${classId}): ${result.examsDeleted} subject entries and ${result.marksDeleted} marks.` });
        return res.json({ message: "Examination and marks deleted.", data: result });
    } catch (error: any) {
        if (error?.code === "P2034" || error?.code === "P2003") {
            return res.status(409).json({ message: "The examination was changed while deleting. Refresh the list and try again." });
        }
        console.error("[delete-exam]", { code: error?.code, type: error?.name });
        return res.status(500).json({ message: "Could not delete the examination. Please try again." });
    }
});

async function moduleDenied(req: AuthRequest, module: string) {
    const userId = resolveAuthUserId(req.user);
    if (!userId) return true;
    const permission = await prisma.userPermission.findUnique({ where: { userId_module: { userId, module } } });
    return permission?.isAllowed === false;
}

router.post("/fee-reminders", auth, async (req: AuthRequest, res: Response) => {
    try {
        if (!isSchoolAdministratorRole(req.user.role) || await moduleDenied(req, "fees")) {
            return res.status(403).json({message: "Fee Center access required"});
        }
        const { studentIds, action, feeType } = req.body ?? {};
        if (!Array.isArray(studentIds) || !studentIds.length || studentIds.length > 2000 ||
            !studentIds.every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647) ||
            !["preview", "send"].includes(action) || (feeType !== undefined && !Object.values(FeeType).includes(feeType))) {
            return res.status(400).json({message: "Choose a valid student list and fee category."});
        }
        const ids = [...new Set<number>(studentIds)];
        const summary = await prisma.$transaction(tx => feeReminders(tx, ids, action === "send", feeType), {timeout: 15000});
        if (action === "send" && summary.queued) {
            void dispatchParentAlerts();
            void logAudit({ req, action: "SEND_FEE_REMINDERS", tag: "FEE", entityType: "ParentAlert",
                details: `Queued ${summary.queued} private reminders for ${feeType ?? "all categories"}.` });
        }
        return res.json(summary);
    } catch {
        return res.status(500).json({ message: "Could not prepare fee reminders. Check the list and retry." });
    }
});

router.post("/release-exam", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({ message: "Unauthorized request" });
        }

        const { examId, examName, classId, isReleased } = req.body;
        if ((isReleased !== undefined && typeof isReleased !== "boolean") || await moduleDenied(req, "exams")) {
            return res.status(403).json({message: "Invalid release request or access denied."});
        }
        const releaseState = isReleased ?? true;
        const id = examId == null ? undefined : Number(examId);
        if (id !== undefined && (!Number.isSafeInteger(id) || id <= 0)) return res.status(400).json({message:"Invalid exam"});
        const target = id ? await prisma.exam.findUnique({ where:{id}, select:{name:true, classId:true} })
            : {name: examName, classId: Number(classId)};
        if (!target || typeof target.name !== "string" || !target.name.trim() || !Number.isSafeInteger(target.classId) ||
            target.classId <= 0 || !(await canManageClass(req.user, target.classId))) {
            return res.status(403).json({message:"Class or exam unavailable"});
        }
        const result = await prisma.$transaction(tx => setExamRelease(tx, target.classId, target.name, releaseState, id), {timeout:15000});
        if (!result) return res.status(404).json({message:"Exam not found"});
        const { updatedCount, queued } = result;
        if (queued) void dispatchParentAlerts();

        if (updatedCount) await logAudit({
            req,
            action: releaseState ? "RELEASE_EXAM_RESULTS" : "UNRELEASE_EXAM_RESULTS",
            tag: "EXAM" as any,
            details: `${releaseState ? 'Released' : 'Unreleased'} exam results (${target.name}) for Class ID #${target.classId}; ${queued} parent alerts`,
            entityType: "Exam",
            entityId: String(id || target.classId),
        });

        void serverCache.clear();

        return res.json({
            message: `Successfully ${releaseState ? 'released' : 'unreleased'} exam results for parents.`,
            isReleased: releaseState,
            updatedCount, queued
        });
    } catch (err: any) {
        console.error("Error releasing exam:", err);
        return res.status(500).json({ message: "Error releasing exam results" });
    }
});


router.post("/save-student-marks", auth, async (req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Unauthorized request" });
        const studentId = Number(req.body?.studentId);
        const entries = req.body?.entries;
        if (!Number.isSafeInteger(studentId) || studentId <= 0 || !Array.isArray(entries) || entries.length < 1 || entries.length > 30) {
            return res.status(400).json({ message: "Select a student and at least one subject" });
        }
        const examIds = entries.map((entry: any) => Number(entry?.examId));
        if (examIds.some((id: number) => !Number.isSafeInteger(id) || id <= 0) || new Set(examIds).size !== examIds.length) {
            return res.status(400).json({ message: "Invalid or duplicate exam subjects" });
        }
        const exams = await prisma.exam.findMany({ where: { id: { in: examIds } }, select: { id: true, classId: true, totalMarks: true } });
        if (exams.length !== entries.length || new Set(exams.map((exam) => exam.classId)).size !== 1) {
            return res.status(400).json({ message: "Subjects must belong to the same class" });
        }
        const classId = exams[0].classId;
        if (!(await canManageClass(req.user, classId))) return res.status(403).json({ message: "Class is not assigned to you" });
        if (!await prisma.student.findFirst({ where: { id: studentId, classId }, select: { id: true } })) {
            return res.status(400).json({ message: "Student is not enrolled in the exam class" });
        }
        const examById = new Map(exams.map((exam) => [exam.id, exam]));
        const marks = entries.map((entry: any) => Number(entry?.marks));
        if (entries.some((entry: any, index: number) => entry?.marks === '' || entry?.marks === null || entry?.marks === undefined || !Number.isFinite(marks[index]) || marks[index] < 0 || marks[index] > examById.get(examIds[index])!.totalMarks)) {
            return res.status(400).json({ message: "Marks must be within each subject's maximum" });
        }
        const saved = await prisma.$transaction(entries.map((entry: any, index: number) => prisma.mark.upsert({
            where: { examId_studentId: { examId: examIds[index], studentId } },
            update: { marks: marks[index] },
            create: { examId: examIds[index], studentId, marks: marks[index] },
        })));
        serverCache.clear();
        return res.json({ message: "Student marks saved", data: saved });
    } catch (error: any) {
        console.error("[save-student-marks]", { code: error?.code, type: error?.name });
        return res.status(500).json({ message: "Could not save student marks" });
    }
});

router.post("/create-marks", auth, async(req: AuthRequest, res: Response) => {
    try { 
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({message: "Unauthorized request"});
        }

        const {examId, marks, studentId} = req.body;

        if (examId === undefined || marks === undefined || studentId === undefined || marks === null || marks === '') {
            return res.status(400).json({message: "Missing required fields"});
        }

        const markNum = Number(marks);
        if (isNaN(markNum) || markNum < 0) {
            return res.status(400).json({message: "Marks must be a valid non-negative number"});
        }

        const exam = await prisma.exam.findUnique({
            where: { id: Number(examId) }
        });

        if (!exam) {
            return res.status(404).json({message: "Exam not found"});
        }

        if (!(await canManageClass(req.user, exam.classId))) return res.status(403).json({message:"Class is not assigned to you"});
        if (!await prisma.student.findFirst({where:{id:Number(studentId),classId:exam.classId},select:{id:true}})) return res.status(400).json({message:"Student is not enrolled in the exam class"});
        if (markNum > exam.totalMarks) {
            return res.status(400).json({message: `Marks obtained (${markNum}) cannot exceed maximum marks (${exam.totalMarks})`});
        }

        const result = await prisma.mark.upsert({
            where: {
                examId_studentId: {
                    examId: Number(examId),
                    studentId: Number(studentId)
                }
            },
            update: {
                marks: markNum
            },
            create: {
                examId: Number(examId),
                marks: markNum,
                studentId: Number(studentId)
            }
        });

        void serverCache.clear();
        res.json({message: "Marks Created/Updated successfully!", data: result });
    } catch (err: any) {
        console.error("Error creating marks:", err);
        return res.status(400).json({message: err?.message || "Error creating marks details"});
    }
})

router.put("/update-class/:id", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
            return res.status(403).json({message : "UnAuthorized request"});
        }

        const {name, section, teacherId, teacherIds} = req.body;
        const classId = Number(req.params.id);

        const isclassexisted = await prisma.class.findUnique({
            where: {id: classId}
        });

        if (!isclassexisted) {
            return res.status(400).json({message: "Class not found"});
        }

        let targetTeacherIds: number[] = [];
        const hasTeacherList = Array.isArray(teacherIds);
        if (hasTeacherList && teacherIds.length > 0) {
            targetTeacherIds = teacherIds.map((id: any) => Number(id)).filter(Number.isFinite);
        } else if (!hasTeacherList && teacherId !== undefined && teacherId !== null) {
            const primaryId = Number(teacherId);
            if (Number.isFinite(primaryId)) targetTeacherIds = [primaryId];
        }

        const primaryTeacherId = hasTeacherList
            ? (targetTeacherIds[0] ?? null)
            : (targetTeacherIds.length > 0 ? targetTeacherIds[0] : (teacherId !== undefined ? Number(teacherId) : isclassexisted.teacherId));
        const nextName = typeof name === 'string' ? name.trim() : isclassexisted.name;
        const nextSection = typeof section === 'string' ? section.trim() : isclassexisted.section;
        if (!nextName || !nextSection) {
            return res.status(400).json({message: "Class name and section name are required"});
        }

        const updatedClass = await prisma.$transaction(async (tx) => {
            // Delete existing teacher assignments for this class
            await tx.classTeacher.deleteMany({
                where: { classId }
            });

            // Create new teacher assignments
            if (targetTeacherIds.length > 0) {
                await tx.classTeacher.createMany({
                    data: targetTeacherIds.map((tId) => ({
                        classId,
                        teacherId: tId
                    }))
                });
            }

            return tx.class.update({
                where: { id: classId },
                data: {
                    name: nextName,
                    section: nextSection,
                    teacherId: primaryTeacherId
                },
                include: {
                    teacher: true,
                    teachers: {
                        include: {
                            teacher: true
                        }
                    }
                }
            });
        });

        void serverCache.clear();

        void logAudit({
            req,
            action: "UPDATE_CLASS_ASSIGNMENTS",
            tag: "CLASS",
            details: `Updated teacher assignments for Class ${updatedClass.name} ${updatedClass.section}`,
            entityType: "Class",
            entityId: updatedClass.id,
        });

        res.json({message: "Class details updated successfully", data: updatedClass});
    } catch(err) {
        console.error("Error updating class details:", err);
        return res.status(400).json({message: "Error updating class details, Contact developer"});
    }
})


router.put("/update-marks/:id", auth, async (req: AuthRequest, res: Response) => {
  try {

    if (!isStaffRole(req.user.role)) {
      return res.status(403).json({ message: "Unauthorized request" });
    }

    const { examId, marks, studentId } = req.body;

    const marksId = Number(req.params.id);

    const existing = await prisma.mark.findUnique({
      where: { id: marksId }, include:{exam:true,student:{select:{classId:true}}}
    });

    if (!existing) {
      return res.status(404).json({ message: "Marks record not found" });
    }

    if (!(await canManageClass(req.user,existing.exam.classId))) return res.status(403).json({message:"Class is not assigned to you"});
    if ((examId !== undefined && Number(examId) !== existing.examId) || (studentId !== undefined && Number(studentId) !== existing.studentId) || existing.student.classId !== existing.exam.classId ||
        typeof marks !== "number" || !Number.isFinite(marks) || marks < 0 || marks > existing.exam.totalMarks)
      return res.status(400).json({message:"Invalid mark or exam assignment"});
    const updatedMarks = await prisma.mark.update({
      where: { id: marksId },
      data: {
        marks
      },
      include: {
        student: true,
        exam: true
      }
    });

    void serverCache.clear();
    res.json({message: "Successfully updated marks", data: updatedMarks});
  } catch (err) {
    console.log(err);
    return res.status(500).json({ message: "Error updating marks" });
  }
});

router.put("/update-subject/:id", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({ message: "Unauthorized request" });
        }

        const {name} = req.body;

        const subjectId = Number(req.params.id);

        const existing = await prisma.subject.findUnique({
            where: {id: subjectId},
        })
        
        if (!existing) {
            return res.status(400).json({message: "Subject not found"});
        }
        
        const updatedSubject = await prisma.subject.update({
            where: {id: subjectId},
            data: { name }
        })
        
        res.json({message: "Subject name updated successfully", data: updatedSubject})
    } catch(err) {
        console.log(err)
        return res.status(400).json({message: "Error updating the subject name, Contact developer"})
    }
})

router.put("/update-subject-classes/:id", auth, async(req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({ message: "Unauthorized request" });
        }

        const subjectId = Number(req.params.id);
        const { classIds } = req.body as { classIds?: number[] };

        if (!Array.isArray(classIds)) {
            return res.status(400).json({ message: "classIds must be an array" });
        }

        const subject = await prisma.subject.findUnique({
            where: { id: subjectId }
        });

        if (!subject) {
            return res.status(404).json({ message: "Subject not found" });
        }

        const normalizedClassIds = Array.from(new Set(classIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));

        if (normalizedClassIds.length > 0) {
            const existingClasses = await prisma.class.findMany({
                where: { id: { in: normalizedClassIds } },
                select: { id: true }
            });

            if (existingClasses.length !== normalizedClassIds.length) {
                return res.status(400).json({ message: "One or more classIds are invalid" });
            }
        }

        const currentMappings = await prisma.classSubject.findMany({
            where: { subjectId },
            select: { classId: true }
        });

        const currentClassIds = currentMappings.map((item) => item.classId);
        const toAdd = normalizedClassIds.filter((id) => !currentClassIds.includes(id));
        const toRemove = currentClassIds.filter((id) => !normalizedClassIds.includes(id));

        await prisma.$transaction(async (tx) => {
            if (toRemove.length > 0) {
                await tx.classSubject.deleteMany({
                    where: {
                        subjectId,
                        classId: { in: toRemove }
                    }
                });
            }

            if (toAdd.length > 0) {
                await tx.classSubject.createMany({
                    data: toAdd.map((classId) => ({
                        classId,
                        subjectId
                    })),
                    skipDuplicates: true
                });
            }
        });

        const updatedMappings = await prisma.classSubject.findMany({
            where: { subjectId },
            include: {
                class: true,
                subject: true
            }
        });

        return res.json({
            message: "Subject class mappings updated successfully",
            data: updatedMappings
        });
    } catch (err) {
        console.log(err);
        return res.status(400).json({ message: "Error updating subject class mappings, Contact developer" });
    }
});

router.delete("/delete-class/:id", auth, async (req: AuthRequest, res: Response) => {
    try {
        if (!isExecutiveRole(req.user.role)) {
            return res.status(403).json({ message: "UnAuthorized request" });
        }

        const classId = Number(req.params.id);
        if (!Number.isFinite(classId) || classId <= 0) {
            return res.status(400).json({ message: "Invalid class ID" });
        }

        const existingClass = await prisma.class.findUnique({
            where: { id: classId }
        });

        if (!existingClass) {
            return res.status(404).json({ message: "Class not found" });
        }

        await prisma.$transaction(async (tx) => {
            // Delete dependent records linked to the class
            await tx.classSubject.deleteMany({ where: { classId } });
            await tx.classTeacher.deleteMany({ where: { classId } });
            await tx.timeTable.deleteMany({ where: { classId } });

            // Delete exams & related marks for this class
            const classExams = await tx.exam.findMany({ where: { classId }, select: { id: true } });
            const examIds = classExams.map((e) => e.id);
            if (examIds.length > 0) {
                await tx.mark.deleteMany({ where: { examId: { in: examIds } } });
                await tx.exam.deleteMany({ where: { classId } });
            }

            // Delete attendance sessions & records for this class
            const sessions = await tx.attendanceSession.findMany({ where: { classId }, select: { id: true } });
            const sessionIds = sessions.map((s) => s.id);
            if (sessionIds.length > 0) {
                await tx.attendance.deleteMany({ where: { sessionId: { in: sessionIds } } });
                await tx.attendanceSession.deleteMany({ where: { classId } });
            }

            // Delete students belonging to this class (and their associated records)
            const classStudents = await tx.student.findMany({ where: { classId }, select: { id: true } });
            const studentIds = classStudents.map((s) => s.id);
            if (studentIds.length > 0) {
                await tx.parentStudent.deleteMany({ where: { studentId: { in: studentIds } } });
                await tx.fee.deleteMany({ where: { studentId: { in: studentIds } } });
                await tx.mark.deleteMany({ where: { studentId: { in: studentIds } } });
                await tx.attendance.deleteMany({ where: { studentId: { in: studentIds } } });
                await tx.student.deleteMany({ where: { classId } });
            }

            // Delete the class
            await tx.class.delete({ where: { id: classId } });
        });

        void serverCache.clear();

        void logAudit({
            req,
            action: "DELETE_CLASS",
            tag: "CLASS",
            details: `Deleted Class ${existingClass.name} ${existingClass.section}`,
            entityType: "Class",
            entityId: existingClass.id,
        });

        return res.json({ message: "Class deleted successfully" });
    } catch (err: any) {
        console.error("Error deleting class:", err);
        return res.status(400).json({ message: err?.message || "Failed to delete class" });
    }
});

router.put("/update-exam/:id", auth, async (req: AuthRequest, res: Response) => {
    try {
        if (!isStaffRole(req.user.role)) {
            return res.status(403).json({ message: "Unauthorized request" });
        }

        const { name, totalMarks, subjectId, examDate, classId } = req.body;

        const examId = Number(req.params.id);

        const existing = await prisma.exam.findUnique({
            where: {id: examId}
        })

        if (!existing) {
            return res.status(400).json({message: "Exam not found"});
        }

        if (!(await canManageClass(req.user,existing.classId)) || (classId && !(await canManageClass(req.user,Number(classId))))) return res.status(403).json({message:"Class unavailable"});
        const updatedExam = await prisma.exam.update({
            where: {id: examId},
            data : {
                name,
                totalMarks,
                subjectId,
                examDate,
                classId
            },

            include : {
                subject: true,
                class: true
            }
        })

        res.json({message: "Succesfully updated exam details", data: updatedExam})
    } catch (err) {
        console.log(err)
        return res.status(400).json({message: "Error updating exam details, Contact developer"})
    }
})

router.get("/list-all", auth, async (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can list all classes" });
    }
    try {
        const classes = await prisma.class.findMany({
            select: {
                id: true,
                name: true,
                section: true,
                teacherId: true,
            },
            orderBy: [
                { name: "asc" },
                { section: "asc" }
            ]
        });
        return res.json({ message: "Fetched all classes", data: classes });
    } catch (err: any) {
        console.error("Error fetching all classes:", err);
        return res.status(500).json({ message: "Failed to fetch classes", error: err?.message });
    }
});

router.post("/create-quick", auth, async (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user.role) && req.user.role !== "RECEPTIONIST") {
        return res.status(403).json({ message: "Only school administrators can create classes" });
    }
    try {
        const { name, section } = req.body;
        const className = typeof name === "string" ? name.trim().toUpperCase() : "";
        const sectionName = typeof section === "string" ? section.trim().toUpperCase() : "";

        if (!className || !sectionName) {
            return res.status(400).json({ message: "Class name and section are required" });
        }

        const existing = await prisma.class.findUnique({
            where: {
                name_section: {
                    name: className,
                    section: sectionName
                }
            }
        });

        if (existing) {
            return res.json({ message: "Class already exists", data: existing });
        }

        const created = await prisma.class.create({
            data: {
                name: className,
                section: sectionName,
            }
        });

        void serverCache.clear();
        return res.json({ message: "Class created successfully", data: created });
    } catch (err: any) {
        console.error("Error creating quick class:", err);
        return res.status(500).json({ message: "Failed to create class", error: err?.message });
    }
});

export default router;
