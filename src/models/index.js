const { sequelize } = require('../sequelize');

const defineUser = require('./User');
const defineStaffProfile = require('./StaffProfile');
const defineAttendance = require('./Attendance');
const defineLeaveRequest = require('./LeaveRequest');
const defineLeaveTemplate = require('./LeaveTemplate');
const defineLeaveTemplateCategory = require('./LeaveTemplateCategory');
const defineStaffLeaveAssignment = require('./StaffLeaveAssignment');
const defineLeaveBalance = require('./LeaveBalance');
const defineAppSetting = require('./AppSetting');
const defineDocumentType = require('./DocumentType');
const defineStaffDocument = require('./StaffDocument');
const defineExpenseClaim = require('./expenseClaim');
const defineAppraisal = require('./Appraisal');
const defineRating = require('./Rating');
const defineShiftTemplate = require('./ShiftTemplate');
const defineHolidayTemplate = require('./HolidayTemplate');
const defineHolidayDate = require('./HolidayDate');
const defineStaffHolidayAssignment = require('./StaffHolidayAssignment');
const defineShiftBreak = require('./ShiftBreak');
const defineShiftRotationalSlot = require('./ShiftRotationalSlot');
const defineStaffShiftAssignment = require('./StaffShiftAssignment');
const defineSalarySetting = require('./SalarySetting');
const defineSalaryAccess = require('./SalaryAccess');
const defineAttendanceTemplate = require('./AttendanceTemplate');
const defineStaffAttendanceAssignment = require('./StaffAttendanceAssignment');
const defineSalaryTemplate = require('./SalaryTemplate');
const defineStaffSalaryAssignment = require('./StaffSalaryAssignment');
const defineSalesVisit = require('./SalesVisit');
const defineSalesVisitAttachment = require('./SalesVisitAttachment');
const defineOrgAccount = require('./OrgAccount');
const defineChannelPartner = require('./ChannelPartner');
const defineClient = require('./Client');              // keep this
const definePlan = require('./Plan');
const defineSubscription = require('./Subscription');
const defineRole = require('./Role');
const definePermission = require('./Permission');
const defineRolePermission = require('./RolePermission');
const defineUserRole = require('./UserRole');
const defineBadge = require('./Badge');
const defineBadgePermission = require('./BadgePermission');
const defineStaffBadge = require('./StaffBadge');
const defineBadgeStaffAssignment = require('./BadgeStaffAssignment');
const defineAssignedJob = require('./AssignedJob');
const defineSalesTarget = require('./SalesTarget');
const defineOrder = require('./Order');
const defineOrderItem = require('./OrderItem');
const defineOrderProduct = require('./OrderProduct');
const defineStaffOrderProduct = require('./StaffOrderProduct');
const defineIncentiveTarget = require('./IncentiveTarget');
const defineSite = require('./Site');
const defineWorkUnit = require('./WorkUnit');
const defineRoute = require('./Route');
const defineRouteStop = require('./RouteStop');
const defineStaffRouteAssignment = require('./StaffRouteAssignment');
const defineRouteStopCheckin = require('./RouteStopCheckin');
const defineSiteCheckpoint = require('./SiteCheckpoint');
const definePatrolLog = require('./PatrolLog');
const defineAIAnomaly = require('./AIAnomaly');
const defineReliabilityScore = require('./ReliabilityScore');
const defineSalaryForecast = require('./SalaryForecast');
const defineOtpVerify = require('./OtpVerify');
const defineBusinessFunction = require('./BusinessFunction');
const defineBusinessFunctionValue = require('./BusinessFunctionValue');
const defineWeeklyOffTemplate = require('./WeeklyOffTemplate');
const defineStaffWeeklyOffAssignment = require('./StaffWeeklyOffAssignment');
const defineOrgBrand = require('./OrgBrand');
const defineOrgBankAccount = require('./OrgBankAccount');
const defineOrgKyb = require('./OrgKyb');
const defineOrgBusinessInfo = require('./OrgBusinessInfo');
const defineGeofenceTemplate = require('./GeofenceTemplate');
const defineGeofenceSite = require('./GeofenceSite');
const defineStaffGeofenceAssignment = require('./StaffGeofenceAssignment');
const defineLocationPing = require('./LocationPing');
const defineDeviceInfo = require('./DeviceInfo');
const definePayrollCycle = require('./PayrollCycle');
const definePayrollLine = require('./PayrollLine');
const defineFnFSetting = require('./FnFSetting');
const defineFnFSettlement = require('./FnFSettlement');
const defineAsset = require('./Asset');
const defineAssetAssignment = require('./AssetAssignment');
const defineAssetMaintenance = require('./AssetMaintenance');
const defineStaffLoan = require('./StaffLoan');
const defineLoan = require('./loan');
const defineLetterTemplate = require('./LetterTemplate');
const defineStaffLetter = require('./StaffLetter');
const defineSalesIncentiveRule = require('./SalesIncentiveRule');
const defineStaffIncentiveRule = require('./StaffIncentiveRule');
const defineStaffSalesIncentive = require('./StaffSalesIncentive');
const defineLeaveEncashment = require('./LeaveEncashment');
const defineAttendanceAutomationRule = require('./AttendanceAutomationRule');
const defineActivity = require('./Activity');
const defineActivityTitle = require('./ActivityTitle');
const defineMeeting = require('./Meeting');
const defineMeetingAttendee = require('./MeetingAttendee');
const defineTicket = require('./Ticket');
const defineTicketAssignee = require('./TicketAssignee');
const defineTaskObserverMapping = require('./TaskObserverMapping');
const defineActivityHistory = require('./ActivityHistory');
const defineMeetingHistory = require('./MeetingHistory');
const defineStaffRoster = require('./StaffRoster');
const defineStaffAdvance = require('./StaffAdvance');
const defineOvertimeRule = require('./OvertimeRule');
const defineStaffOvertimeAssignment = require('./StaffOvertimeAssignment');
const defineEarlyExitRule = require('./EarlyExitRule');
const defineStaffEarlyExitAssignment = require('./StaffEarlyExitAssignment');
const defineBreakRule = require('./BreakRule');
const defineStaffBreakAssignment = require('./StaffBreakAssignment');
const defineEarlyOvertimeRule = require('./EarlyOvertimeRule');
const defineStaffEarlyOvertimeAssignment = require('./StaffEarlyOvertimeAssignment');
const defineLatePunchInRule = require('./LatePunchInRule');
const defineStaffLatePunchInAssignment = require('./StaffLatePunchInAssignment');
const defineJobPosting = require('./JobPosting');
const defineCandidate = require('./Candidate');
const defineInterview = require('./Interview');
const defineMailCampaign = require('./MailCampaign');
const defineMailQueue = require('./MailQueue');
const defineSocialPost = require('./SocialPost');
const defineSocialLike = require('./SocialLike');
const defineTenureBonusRule = require('./TenureBonusRule');
const defineStaffTenureBonusAssignment = require('./StaffTenureBonusAssignment');
const defineSocialComment = require('./SocialComment');
const defineLead = require('./Lead');
const defineLeadConfig = require('./LeadConfig');
const defineHolidayWorkPayRule = require('./HolidayWorkPayRule');
const defineStaffHolidayWorkPayAssignment = require('./StaffHolidayWorkPayAssignment');
const defineClientAssignment = require('./ClientAssignment');
const defineNotification = require('./Notification');
const defineAuditLog = require('./AuditLog');
const defineRefreshToken = require('./RefreshToken');
const defineShiftRotationGroup = require('./ShiftRotationGroup');
const defineShiftRotationRule = require('./ShiftRotationRule');
const defineBiometricPunch = require('./BiometricPunch');
const defineOrgAddonSetting = require('./OrgAddonSetting');
const defineAttendancePunch = require('./AttendancePunch');
const defineAttendanceRegularization = require('./AttendanceRegularization');
const defineLatePunchApproval = require('./LatePunchApproval');
const defineOutdoorDutyRequest = require('./OutdoorDutyRequest');
const defineStaffRosterChangeRequest = require('./StaffRosterChangeRequest');
const definePmsAppraisalCycle = require('./PmsAppraisalCycle');
const definePmsKraTemplate = require('./PmsKraTemplate');
const definePmsKpiTemplate = require('./PmsKpiTemplate');
const definePmsGoal = require('./PmsGoal');
const definePmsRatingScale = require('./PmsRatingScale');
const definePmsSelfAppraisal = require('./PmsSelfAppraisal');
const definePmsCompetency = require('./PmsCompetency');
const definePmsCompetencyAssessment = require('./PmsCompetencyAssessment');
const definePmsSalaryRevision = require('./PmsSalaryRevision');
const defineTeamAssignment = require('./TeamAssignment');
const defineBlogCategory = require('./BlogCategory');
const defineBlog = require('./Blog');
const defineVideoCategory = require('./VideoCategory');
const defineVideoTutorial = require('./VideoTutorial');





const User = defineUser(sequelize);
const StaffProfile = defineStaffProfile(sequelize);
const Attendance = defineAttendance(sequelize);
const LeaveRequest = defineLeaveRequest(sequelize);
const LeaveTemplate = defineLeaveTemplate(sequelize);
const LeaveTemplateCategory = defineLeaveTemplateCategory(sequelize);
const StaffLeaveAssignment = defineStaffLeaveAssignment(sequelize);
const LeaveBalance = defineLeaveBalance(sequelize);
const AppSetting = defineAppSetting(sequelize);
const DocumentType = defineDocumentType(sequelize);
const StaffDocument = defineStaffDocument(sequelize);
const ExpenseClaim = defineExpenseClaim(sequelize, require('sequelize'));
const Appraisal = defineAppraisal(sequelize);
const Rating = defineRating(sequelize);
const ShiftTemplate = defineShiftTemplate(sequelize);
const HolidayTemplate = defineHolidayTemplate(sequelize);
const HolidayDate = defineHolidayDate(sequelize);
const StaffHolidayAssignment = defineStaffHolidayAssignment(sequelize);
const ShiftBreak = defineShiftBreak(sequelize);
const ShiftRotationalSlot = defineShiftRotationalSlot(sequelize);
const StaffShiftAssignment = defineStaffShiftAssignment(sequelize);
const SalarySetting = defineSalarySetting(sequelize);
const SalaryAccess = defineSalaryAccess(sequelize);
const AttendanceTemplate = defineAttendanceTemplate(sequelize);
const StaffAttendanceAssignment = defineStaffAttendanceAssignment(sequelize);
const SalaryTemplate = defineSalaryTemplate(sequelize);
const StaffSalaryAssignment = defineStaffSalaryAssignment(sequelize);
const SalesVisit = defineSalesVisit(sequelize);
const SalesVisitAttachment = defineSalesVisitAttachment(sequelize);
const OrgAccount = defineOrgAccount(sequelize);
const ChannelPartner = defineChannelPartner(sequelize);
const Client = defineClient(sequelize);                // keep this
const Plan = definePlan(sequelize);
const Subscription = defineSubscription(sequelize);
const Role = defineRole(sequelize);
const Permission = definePermission(sequelize);
const RolePermission = defineRolePermission(sequelize);
const UserRole = defineUserRole(sequelize);
const Badge = defineBadge(sequelize);
const BadgePermission = defineBadgePermission(sequelize);
const StaffBadge = defineStaffBadge(sequelize);
const BadgeStaffAssignment = defineBadgeStaffAssignment(sequelize);
const AssignedJob = defineAssignedJob(sequelize);
const TicketHistory = require('./TicketHistory')(sequelize);
const SalesTarget = defineSalesTarget(sequelize);
const Order = defineOrder(sequelize);
const OrderItem = defineOrderItem(sequelize);
const OrderProduct = defineOrderProduct(sequelize);
const StaffOrderProduct = defineStaffOrderProduct(sequelize);
const IncentiveTarget = defineIncentiveTarget(sequelize);
const Site = defineSite(sequelize);
const WorkUnit = defineWorkUnit(sequelize);
const Route = defineRoute(sequelize);
const RouteStop = defineRouteStop(sequelize);
const StaffRouteAssignment = defineStaffRouteAssignment(sequelize);
const RouteStopCheckin = defineRouteStopCheckin(sequelize);
const SiteCheckpoint = defineSiteCheckpoint(sequelize);
const PatrolLog = definePatrolLog(sequelize);
const AIAnomaly = defineAIAnomaly(sequelize);
const ReliabilityScore = defineReliabilityScore(sequelize);
const SalaryForecast = defineSalaryForecast(sequelize);
const OtpVerify = defineOtpVerify(sequelize);
const BusinessFunction = defineBusinessFunction(sequelize);
const BusinessFunctionValue = defineBusinessFunctionValue(sequelize);
const WeeklyOffTemplate = defineWeeklyOffTemplate(sequelize);
const StaffWeeklyOffAssignment = defineStaffWeeklyOffAssignment(sequelize);
const OrgBrand = defineOrgBrand(sequelize);
const OrgBankAccount = defineOrgBankAccount(sequelize);
const OrgKyb = defineOrgKyb(sequelize);
const OrgBusinessInfo = defineOrgBusinessInfo(sequelize);
const GeofenceTemplate = defineGeofenceTemplate(sequelize);
const GeofenceSite = defineGeofenceSite(sequelize);
const StaffGeofenceAssignment = defineStaffGeofenceAssignment(sequelize);
const LocationPing = defineLocationPing(sequelize);
const DeviceInfo = defineDeviceInfo(sequelize);
const PayrollCycle = definePayrollCycle(sequelize);
const PayrollLine = definePayrollLine(sequelize);
const FnFSetting = defineFnFSetting(sequelize);
const FnFSettlement = defineFnFSettlement(sequelize);
const Asset = defineAsset(sequelize);
const AssetAssignment = defineAssetAssignment(sequelize);
const AssetMaintenance = defineAssetMaintenance(sequelize);
const StaffLoan = defineStaffLoan(sequelize);
const Loan = defineLoan(sequelize, require('sequelize'));
const LetterTemplate = defineLetterTemplate(sequelize);
const StaffLetter = defineStaffLetter(sequelize);
const SalesIncentiveRule = defineSalesIncentiveRule(sequelize);
const StaffIncentiveRule = defineStaffIncentiveRule(sequelize);
const StaffSalesIncentive = defineStaffSalesIncentive(sequelize);
const AttendanceAutomationRule = defineAttendanceAutomationRule(sequelize);
const LeaveEncashment = defineLeaveEncashment(sequelize);
const Activity = defineActivity(sequelize);
const ActivityTitle = defineActivityTitle(sequelize);
const Meeting = defineMeeting(sequelize);
const MeetingAttendee = defineMeetingAttendee(sequelize);
const Ticket = defineTicket(sequelize);
const TicketAssignee = defineTicketAssignee(sequelize);
const TaskObserverMapping = defineTaskObserverMapping(sequelize);
const ActivityHistory = defineActivityHistory(sequelize);
const MeetingHistory = defineMeetingHistory(sequelize);
const StaffRoster = defineStaffRoster(sequelize);
const StaffAdvance = defineStaffAdvance(sequelize);
const OvertimeRule = defineOvertimeRule(sequelize);
const StaffOvertimeAssignment = defineStaffOvertimeAssignment(sequelize);
const EarlyExitRule = defineEarlyExitRule(sequelize);
const StaffEarlyExitAssignment = defineStaffEarlyExitAssignment(sequelize);
const BreakRule = defineBreakRule(sequelize);
const StaffBreakAssignment = defineStaffBreakAssignment(sequelize);
const EarlyOvertimeRule = defineEarlyOvertimeRule(sequelize);
const StaffEarlyOvertimeAssignment = defineStaffEarlyOvertimeAssignment(sequelize);
const LatePunchInRule = defineLatePunchInRule(sequelize);
const StaffLatePunchInAssignment = defineStaffLatePunchInAssignment(sequelize);
const JobPosting = defineJobPosting(sequelize);
const Candidate = defineCandidate(sequelize);
const Interview = defineInterview(sequelize);
const MailCampaign = defineMailCampaign(sequelize);
const MailQueue = defineMailQueue(sequelize);
const SocialPost = defineSocialPost(sequelize);
const SocialLike = defineSocialLike(sequelize);
const SocialComment = defineSocialComment(sequelize);
const TenureBonusRule = defineTenureBonusRule(sequelize);
const StaffTenureBonusAssignment = defineStaffTenureBonusAssignment(sequelize);
const Lead = defineLead(sequelize);
const LeadConfig = defineLeadConfig(sequelize);
const HolidayWorkPayRule = defineHolidayWorkPayRule(sequelize);
const StaffHolidayWorkPayAssignment = defineStaffHolidayWorkPayAssignment(sequelize);
const ClientAssignment = defineClientAssignment(sequelize);
const Notification = defineNotification(sequelize);
const AuditLog = defineAuditLog(sequelize);
const RefreshToken = defineRefreshToken(sequelize);
const ShiftRotationGroup = defineShiftRotationGroup(sequelize);
const ShiftRotationRule = defineShiftRotationRule(sequelize);
const BiometricPunch = defineBiometricPunch(sequelize);
const OrgAddonSetting = defineOrgAddonSetting(sequelize);
const AttendancePunch = defineAttendancePunch(sequelize);
const AttendanceRegularization = defineAttendanceRegularization(sequelize);
const LatePunchApproval = defineLatePunchApproval(sequelize);
const OutdoorDutyRequest = defineOutdoorDutyRequest(sequelize);
const StaffRosterChangeRequest = defineStaffRosterChangeRequest(sequelize);
const PmsAppraisalCycle = definePmsAppraisalCycle(sequelize);
const PmsKraTemplate = definePmsKraTemplate(sequelize);
const PmsKpiTemplate = definePmsKpiTemplate(sequelize);
const PmsGoal = definePmsGoal(sequelize);
const PmsRatingScale = definePmsRatingScale(sequelize);
const PmsSelfAppraisal = definePmsSelfAppraisal(sequelize);
const PmsCompetency = definePmsCompetency(sequelize);
const PmsCompetencyAssessment = definePmsCompetencyAssessment(sequelize);
const PmsSalaryRevision = definePmsSalaryRevision(sequelize);
const TeamAssignment = defineTeamAssignment(sequelize);
const BlogCategory = defineBlogCategory(sequelize);
const Blog = defineBlog(sequelize);
const VideoCategory = defineVideoCategory(sequelize);
const VideoTutorial = defineVideoTutorial(sequelize);

BlogCategory.hasMany(Blog, { foreignKey: 'categoryId', as: 'blogs' });
Blog.belongsTo(BlogCategory, { foreignKey: 'categoryId', as: 'category' });

VideoCategory.hasMany(VideoTutorial, { foreignKey: 'categoryId', as: 'videos' });
VideoTutorial.belongsTo(VideoCategory, { foreignKey: 'categoryId', as: 'category' });

OrgAccount.hasMany(TeamAssignment, { foreignKey: 'orgAccountId', as: 'teamAssignments' });
TeamAssignment.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(TeamAssignment, { foreignKey: 'leaderUserId', as: 'ledTeamAssignments' });
TeamAssignment.belongsTo(User, { foreignKey: 'leaderUserId', as: 'leader' });

User.hasMany(TeamAssignment, { foreignKey: 'memberUserId', as: 'memberTeamAssignments' });
TeamAssignment.belongsTo(User, { foreignKey: 'memberUserId', as: 'member' });

OrgAccount.hasMany(PmsSalaryRevision, { foreignKey: 'orgAccountId', as: 'pmsSalaryRevisions' });
PmsSalaryRevision.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(PmsSalaryRevision, { foreignKey: 'userId', as: 'salaryRevisions' });
PmsSalaryRevision.belongsTo(User, { foreignKey: 'userId', as: 'employee' });

User.hasMany(PmsSalaryRevision, { foreignKey: 'approvedBy', as: 'approvedSalaryRevisions' });
PmsSalaryRevision.belongsTo(User, { foreignKey: 'approvedBy', as: 'approver' });

User.hasMany(PmsSalaryRevision, { foreignKey: 'requestedBy', as: 'requestedSalaryRevisions' });
PmsSalaryRevision.belongsTo(User, { foreignKey: 'requestedBy', as: 'requester' });

OrgAccount.hasMany(PmsCompetency, { foreignKey: 'orgAccountId', as: 'pmsCompetencies' });
PmsCompetency.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.hasMany(PmsCompetencyAssessment, { foreignKey: 'orgAccountId', as: 'pmsCompetencyAssessments' });
PmsCompetencyAssessment.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(PmsCompetencyAssessment, { foreignKey: 'employeeId', as: 'competencyAssessments' });
PmsCompetencyAssessment.belongsTo(User, { foreignKey: 'employeeId', as: 'employee' });

PmsCompetency.hasMany(PmsCompetencyAssessment, { foreignKey: 'competencyId', as: 'competency' });

OrgAccount.hasMany(PmsRatingScale, { foreignKey: 'orgAccountId', as: 'pmsRatingScales' });
PmsRatingScale.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.hasMany(PmsSelfAppraisal, { foreignKey: 'orgAccountId', as: 'pmsSelfAppraisals' });
PmsSelfAppraisal.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(PmsSelfAppraisal, { foreignKey: 'userId', as: 'pmsSelfAppraisals' });
PmsSelfAppraisal.belongsTo(User, { foreignKey: 'userId', as: 'employee' });
PmsSelfAppraisal.belongsTo(User, { foreignKey: 'overrideBy', as: 'overrideUser' });

PmsAppraisalCycle.hasMany(PmsSelfAppraisal, { foreignKey: 'cycleId', as: 'selfAppraisals' });
PmsSelfAppraisal.belongsTo(PmsAppraisalCycle, { foreignKey: 'cycleId', as: 'cycle' });

OrgAccount.hasMany(PmsAppraisalCycle, { foreignKey: 'orgAccountId', as: 'pmsAppraisalCycles' });
PmsAppraisalCycle.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.hasMany(PmsKraTemplate, { foreignKey: 'orgAccountId', as: 'pmsKraTemplates' });
PmsKraTemplate.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.hasMany(PmsKpiTemplate, { foreignKey: 'orgAccountId', as: 'pmsKpiTemplates' });
PmsKpiTemplate.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

PmsKraTemplate.hasMany(PmsKpiTemplate, { foreignKey: 'kraTemplateId', as: 'kpis' });
PmsKpiTemplate.belongsTo(PmsKraTemplate, { foreignKey: 'kraTemplateId', as: 'kra' });

OrgAccount.hasMany(PmsGoal, { foreignKey: 'orgAccountId', as: 'pmsGoals' });
PmsGoal.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(PmsGoal, { foreignKey: 'userId', as: 'pmsGoals' });
PmsGoal.belongsTo(User, { foreignKey: 'userId', as: 'employee' });
PmsGoal.belongsTo(User, { foreignKey: 'assignedBy', as: 'assigner' });
PmsGoal.belongsTo(PmsAppraisalCycle, { foreignKey: 'cycleId', as: 'cycle' });
PmsGoal.belongsTo(PmsKpiTemplate, { foreignKey: 'kpiId', as: 'kpi' });

OrgAccount.hasOne(OrgAddonSetting, { foreignKey: 'orgAccountId', as: 'addonSetting' });
OrgAddonSetting.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Attendance.hasMany(AttendancePunch, { foreignKey: 'attendanceId', as: 'punches' });
AttendancePunch.belongsTo(Attendance, { foreignKey: 'attendanceId', as: 'attendance' });

User.hasMany(AttendancePunch, { foreignKey: 'userId', as: 'punches' });
AttendancePunch.belongsTo(User, { foreignKey: 'userId', as: 'user' });
OrgAccount.hasMany(AttendanceRegularization, { foreignKey: 'orgAccountId', as: 'regularizations', constraints: false });
AttendanceRegularization.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount', constraints: false });
User.hasMany(AttendanceRegularization, { foreignKey: 'userId', as: 'regularizations', constraints: false });
AttendanceRegularization.belongsTo(User, { foreignKey: 'userId', as: 'user', constraints: false });
AttendanceRegularization.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer', constraints: false });

OrgAccount.hasMany(LatePunchApproval, { foreignKey: 'orgAccountId', as: 'latePunchApprovals', constraints: false });
LatePunchApproval.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount', constraints: false });
User.hasMany(LatePunchApproval, { foreignKey: 'userId', as: 'latePunchApprovals', constraints: false });
LatePunchApproval.belongsTo(User, { foreignKey: 'userId', as: 'user', constraints: false });
LatePunchApproval.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer', constraints: false });

OrgAccount.hasMany(OutdoorDutyRequest, { foreignKey: 'orgAccountId', as: 'outdoorDutyRequests', constraints: false });
OutdoorDutyRequest.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount', constraints: false });
User.hasMany(OutdoorDutyRequest, { foreignKey: 'userId', as: 'outdoorDutyRequests', constraints: false });
OutdoorDutyRequest.belongsTo(User, { foreignKey: 'userId', as: 'user', constraints: false });
OutdoorDutyRequest.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer', constraints: false });

OrgAccount.hasMany(StaffRosterChangeRequest, { foreignKey: 'orgAccountId', as: 'rosterChangeRequests', constraints: false });
StaffRosterChangeRequest.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount', constraints: false });
User.hasMany(StaffRosterChangeRequest, { foreignKey: 'userId', as: 'rosterChangeRequests', constraints: false });
StaffRosterChangeRequest.belongsTo(User, { foreignKey: 'userId', as: 'user', constraints: false });
StaffRosterChangeRequest.belongsTo(ShiftTemplate, { foreignKey: 'currentShiftTemplateId', as: 'currentShift', constraints: false });
StaffRosterChangeRequest.belongsTo(ShiftTemplate, { foreignKey: 'requestedShiftTemplateId', as: 'requestedShift', constraints: false });

User.hasMany(BiometricPunch, { foreignKey: 'userId', as: 'biometricPunches' });
BiometricPunch.belongsTo(User, { foreignKey: 'userId', as: 'user' });
OrgAccount.hasMany(BiometricPunch, { foreignKey: 'orgAccountId', as: 'biometricPunches' });
BiometricPunch.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });


OrgAccount.hasMany(Notification, { foreignKey: 'orgAccountId', as: 'notifications' });
Notification.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

// AuditLog associations
User.hasMany(AuditLog, { foreignKey: 'userId', as: 'auditLogs' });
AuditLog.belongsTo(User, { foreignKey: 'userId', as: 'user' });
OrgAccount.hasMany(AuditLog, { foreignKey: 'orgAccountId', as: 'auditLogs' });
AuditLog.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

// RefreshToken associations
User.hasMany(RefreshToken, { foreignKey: 'userId', as: 'refreshTokens' });
RefreshToken.belongsTo(User, { foreignKey: 'userId', as: 'user' });





// Leave Template associations (after models are defined)
LeaveTemplate.hasMany(LeaveTemplateCategory, { foreignKey: 'leaveTemplateId', as: 'categories' });
LeaveTemplateCategory.belongsTo(LeaveTemplate, { foreignKey: 'leaveTemplateId', as: 'template' });
User.hasMany(StaffLeaveAssignment, { foreignKey: 'userId', as: 'leaveAssignments' });
StaffLeaveAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
LeaveTemplate.hasMany(StaffLeaveAssignment, { foreignKey: 'leaveTemplateId', as: 'assignments' });
StaffLeaveAssignment.belongsTo(LeaveTemplate, { foreignKey: 'leaveTemplateId', as: 'template' });
User.hasMany(LeaveBalance, { foreignKey: 'userId', as: 'leaveBalances' });
LeaveBalance.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasOne(StaffProfile, { foreignKey: 'userId', as: 'profile' });
StaffProfile.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasMany(Attendance, { foreignKey: 'userId', as: 'attendance' });
Attendance.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasMany(LeaveRequest, { foreignKey: 'userId', as: 'leaveRequests' });
LeaveRequest.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasMany(LeaveRequest, { foreignKey: 'reviewedBy', as: 'reviewedLeaveRequests' });
LeaveRequest.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer' });

DocumentType.hasMany(StaffDocument, { foreignKey: 'documentTypeId', as: 'staffDocuments' });
StaffDocument.belongsTo(DocumentType, { foreignKey: 'documentTypeId', as: 'type' });

User.hasMany(StaffDocument, { foreignKey: 'userId', as: 'documents' });
StaffDocument.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasMany(StaffShiftAssignment, { foreignKey: 'userId', as: 'shiftAssignments' });
StaffShiftAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });

ShiftTemplate.hasMany(StaffShiftAssignment, { foreignKey: 'shiftTemplateId', as: 'assignments' });
StaffShiftAssignment.belongsTo(ShiftTemplate, { foreignKey: 'shiftTemplateId', as: 'template' });

// Shift breaks associations
ShiftTemplate.hasMany(ShiftBreak, { foreignKey: 'shiftTemplateId', as: 'breaks' });
ShiftBreak.belongsTo(ShiftTemplate, { foreignKey: 'shiftTemplateId', as: 'template' });

// Rotational shift slots associations
ShiftTemplate.hasMany(ShiftRotationalSlot, { foreignKey: 'shiftTemplateId', as: 'slots' });
ShiftRotationalSlot.belongsTo(ShiftTemplate, { foreignKey: 'shiftTemplateId', as: 'template' });

// Holiday templates associations
HolidayTemplate.hasMany(HolidayDate, { foreignKey: 'holidayTemplateId', as: 'holidays' });
HolidayDate.belongsTo(HolidayTemplate, { foreignKey: 'holidayTemplateId', as: 'template' });
User.hasMany(StaffHolidayAssignment, { foreignKey: 'userId', as: 'holidayAssignments' });
StaffHolidayAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
HolidayTemplate.hasMany(StaffHolidayAssignment, { foreignKey: 'holidayTemplateId', as: 'assignments' });
StaffHolidayAssignment.belongsTo(HolidayTemplate, { foreignKey: 'holidayTemplateId', as: 'template' });

// Business Functions associations
BusinessFunction.hasMany(BusinessFunctionValue, { foreignKey: 'businessFunctionId', as: 'values' });
BusinessFunctionValue.belongsTo(BusinessFunction, { foreignKey: 'businessFunctionId', as: 'function' });

// Weekly Off associations
WeeklyOffTemplate.hasMany(StaffWeeklyOffAssignment, { foreignKey: 'weeklyOffTemplateId', as: 'assignments' });
StaffWeeklyOffAssignment.belongsTo(WeeklyOffTemplate, { foreignKey: 'weeklyOffTemplateId', as: 'template' });
User.hasMany(StaffWeeklyOffAssignment, { foreignKey: 'userId', as: 'weeklyOffAssignments' });
StaffWeeklyOffAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Geofence associations
GeofenceTemplate.hasMany(GeofenceSite, { foreignKey: 'geofenceTemplateId', as: 'sites' });
GeofenceSite.belongsTo(GeofenceTemplate, { foreignKey: 'geofenceTemplateId', as: 'template' });
User.hasMany(StaffGeofenceAssignment, { foreignKey: 'userId', as: 'geofenceAssignments' });
StaffGeofenceAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
GeofenceTemplate.hasMany(StaffGeofenceAssignment, { foreignKey: 'geofenceTemplateId', as: 'assignments' });
StaffGeofenceAssignment.belongsTo(GeofenceTemplate, { foreignKey: 'geofenceTemplateId', as: 'template' });
User.hasMany(LocationPing, { foreignKey: 'userId', as: 'locationPings' });
LocationPing.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(DeviceInfo, { foreignKey: 'userId', as: 'devices' });
DeviceInfo.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(Appraisal, { foreignKey: 'userId', as: 'appraisals' });
Appraisal.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(Rating, { foreignKey: 'userId', as: 'ratings' });
Rating.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.hasOne(SalaryAccess, { foreignKey: 'userId', as: 'salaryAccess' });
SalaryAccess.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Attendance Template associations
User.hasMany(StaffAttendanceAssignment, { foreignKey: 'userId', as: 'attendanceAssignments' });
StaffAttendanceAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
AttendanceTemplate.hasMany(StaffAttendanceAssignment, { foreignKey: 'attendanceTemplateId', as: 'assignments' });
StaffAttendanceAssignment.belongsTo(AttendanceTemplate, { foreignKey: 'attendanceTemplateId', as: 'template' });

// Salary Template associations
User.hasMany(StaffSalaryAssignment, { foreignKey: 'userId', as: 'salaryAssignments' });
StaffSalaryAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
SalaryTemplate.hasMany(StaffSalaryAssignment, { foreignKey: 'salaryTemplateId', as: 'assignments' });
StaffSalaryAssignment.belongsTo(SalaryTemplate, { foreignKey: 'salaryTemplateId', as: 'template' });

// User Salary Template association
User.belongsTo(SalaryTemplate, { foreignKey: 'salaryTemplateId', as: 'salaryTemplate' });
SalaryTemplate.hasMany(User, { foreignKey: 'salaryTemplateId', as: 'staff' });

// User Shift Template association
User.belongsTo(ShiftTemplate, { foreignKey: 'shiftTemplateId', as: 'shiftTemplate' });
ShiftTemplate.hasMany(User, { foreignKey: 'shiftTemplateId', as: 'staff' });

// Sales models associations
User.hasMany(SalesVisit, { foreignKey: 'userId', as: 'salesVisits' });
SalesVisit.belongsTo(User, { foreignKey: 'userId', as: 'user' });
SalesVisit.hasMany(SalesVisitAttachment, { foreignKey: 'visitId', as: 'attachments' });
SalesVisitAttachment.belongsTo(SalesVisit, { foreignKey: 'visitId', as: 'visit' });

// Client/AssignedJob associations
Client.hasMany(AssignedJob, { foreignKey: 'clientId', as: 'assignments' });
AssignedJob.belongsTo(Client, { foreignKey: 'clientId', as: 'client' });
AssignedJob.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });

// ClientAssignment associations
Client.belongsToMany(User, { through: ClientAssignment, foreignKey: 'clientId', otherKey: 'staffUserId', as: 'assignedStaff' });
User.belongsToMany(Client, { through: ClientAssignment, foreignKey: 'staffUserId', otherKey: 'clientId', as: 'staffClients' });
ClientAssignment.belongsTo(Client, { foreignKey: 'clientId', as: 'client' });
ClientAssignment.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });
Client.hasMany(ClientAssignment, { foreignKey: 'clientId', as: 'staffAssignments' });
User.hasMany(ClientAssignment, { foreignKey: 'staffUserId', as: 'clientAssignments' });

// SalesTarget associations
User.hasMany(SalesTarget, { foreignKey: 'staffUserId', as: 'salesTargets' });
SalesTarget.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });

// IncentiveTarget associations
User.hasMany(IncentiveTarget, { foreignKey: 'staffUserId', as: 'incentiveTargets' });
IncentiveTarget.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });

// Orders associations
User.hasMany(Order, { foreignKey: 'userId', as: 'orders' });
Order.belongsTo(User, { foreignKey: 'userId', as: 'user' });
Client.hasMany(Order, { foreignKey: 'clientId', as: 'orders' });
Order.belongsTo(Client, { foreignKey: 'clientId', as: 'client' });
AssignedJob.hasMany(Order, { foreignKey: 'assignedJobId', as: 'orders' });
Order.belongsTo(AssignedJob, { foreignKey: 'assignedJobId', as: 'assignedJob' });
Order.hasMany(OrderItem, { foreignKey: 'orderId', as: 'items' });
OrderItem.belongsTo(Order, { foreignKey: 'orderId', as: 'order' });
OrgAccount.hasMany(OrderProduct, { foreignKey: 'orgAccountId', as: 'orderProducts' });
OrderProduct.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrderProduct.hasMany(StaffOrderProduct, { foreignKey: 'orderProductId', as: 'staffAssignments' });
StaffOrderProduct.belongsTo(OrderProduct, { foreignKey: 'orderProductId', as: 'product' });
User.hasMany(StaffOrderProduct, { foreignKey: 'userId', as: 'orderProductAssignments' });
StaffOrderProduct.belongsTo(User, { foreignKey: 'userId', as: 'user' });

SalesIncentiveRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.hasMany(SalesIncentiveRule, { foreignKey: 'orgAccountId', as: 'salesIncentiveRules' });

StaffIncentiveRule.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });
User.hasMany(StaffIncentiveRule, { foreignKey: 'staffUserId', as: 'incentiveRuleAssignments' });

StaffIncentiveRule.belongsTo(SalesIncentiveRule, { foreignKey: 'incentiveRuleId', as: 'rule' });
SalesIncentiveRule.hasMany(StaffIncentiveRule, { foreignKey: 'incentiveRuleId', as: 'staffAssignments' });

StaffIncentiveRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.hasMany(StaffIncentiveRule, { foreignKey: 'orgAccountId', as: 'staffIncentiveRuleAssignments' });

// Staff Sales Incentives (Achievements)
StaffSalesIncentive.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.hasMany(StaffSalesIncentive, { foreignKey: 'orgAccountId', as: 'achievedIncentives' });

StaffSalesIncentive.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });
User.hasMany(StaffSalesIncentive, { foreignKey: 'staffUserId', as: 'achievedIncentives' });

StaffSalesIncentive.belongsTo(SalesIncentiveRule, { foreignKey: 'incentiveRuleId', as: 'rule' });
SalesIncentiveRule.hasMany(StaffSalesIncentive, { foreignKey: 'incentiveRuleId', as: 'achievements' });

StaffSalesIncentive.belongsTo(Order, { foreignKey: 'orderId', as: 'order' });
Order.hasMany(StaffSalesIncentive, { foreignKey: 'orderId', as: 'incentives' });


// Construction models associations
Site.hasMany(WorkUnit, { foreignKey: 'siteId', as: 'workUnits' });
WorkUnit.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
User.hasMany(WorkUnit, { foreignKey: 'userId', as: 'workUnits' });
WorkUnit.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Logistics models associations
Route.hasMany(RouteStop, { foreignKey: 'routeId', as: 'stops' });
RouteStop.belongsTo(Route, { foreignKey: 'routeId', as: 'route' });
User.hasMany(StaffRouteAssignment, { foreignKey: 'userId', as: 'routeAssignments' });
StaffRouteAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
Route.hasMany(StaffRouteAssignment, { foreignKey: 'routeId', as: 'assignments' });
StaffRouteAssignment.belongsTo(Route, { foreignKey: 'routeId', as: 'route' });
User.hasMany(RouteStopCheckin, { foreignKey: 'userId', as: 'routeCheckins' });
RouteStopCheckin.belongsTo(User, { foreignKey: 'userId', as: 'user' });
Route.hasMany(RouteStopCheckin, { foreignKey: 'routeId', as: 'checkins' });
RouteStopCheckin.belongsTo(Route, { foreignKey: 'routeId', as: 'route' });
RouteStop.hasMany(RouteStopCheckin, { foreignKey: 'routeStopId', as: 'checkins' });
RouteStopCheckin.belongsTo(RouteStop, { foreignKey: 'routeStopId', as: 'stop' });

// Security models associations
Site.hasMany(SiteCheckpoint, { foreignKey: 'siteId', as: 'checkpoints' });
SiteCheckpoint.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
User.hasMany(PatrolLog, { foreignKey: 'userId', as: 'patrolLogs' });
PatrolLog.belongsTo(User, { foreignKey: 'userId', as: 'user' });
Site.hasMany(PatrolLog, { foreignKey: 'siteId', as: 'patrolLogs' });
PatrolLog.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
SiteCheckpoint.hasMany(PatrolLog, { foreignKey: 'checkpointId', as: 'patrolLogs' });
PatrolLog.belongsTo(SiteCheckpoint, { foreignKey: 'checkpointId', as: 'checkpoint' });

// AI models associations
User.hasMany(AIAnomaly, { foreignKey: 'userId', as: 'aiAnomalies' });
AIAnomaly.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(ReliabilityScore, { foreignKey: 'userId', as: 'reliabilityScores' });
ReliabilityScore.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(SalaryForecast, { foreignKey: 'userId', as: 'salaryForecasts' });
SalaryForecast.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Subscription / Plan associations
// OrgAccount tenancy associations
OrgAccount.hasMany(User, { foreignKey: 'orgAccountId', as: 'users' });
User.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
ChannelPartner.hasMany(OrgAccount, { foreignKey: 'channelPartnerId', sourceKey: 'channelPartnerId', as: 'clients' });
OrgAccount.belongsTo(ChannelPartner, { foreignKey: 'channelPartnerId', targetKey: 'channelPartnerId', as: 'channelPartner' });

// Subscription / Plan associations (OrgAccount-based)
OrgAccount.hasMany(Subscription, { foreignKey: 'orgAccountId', as: 'subscriptions' });
Subscription.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
Plan.hasMany(Subscription, { foreignKey: 'planId', as: 'subscriptions' });
Subscription.belongsTo(Plan, { foreignKey: 'planId', as: 'plan' });

// Mail Campaign associations
MailCampaign.hasMany(MailQueue, { foreignKey: 'campaignId', as: 'queueItems' });
MailQueue.belongsTo(MailCampaign, { foreignKey: 'campaignId', as: 'campaign' });
MailCampaign.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });

// Role / Permission associations
OrgAccount.hasMany(Role, { foreignKey: 'orgAccountId', as: 'roles' });
Role.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Role.belongsToMany(Permission, {
  through: RolePermission,
  foreignKey: 'roleId',
  otherKey: 'permissionId',
  as: 'permissions'
});
Permission.belongsToMany(Role, {
  through: RolePermission,
  foreignKey: 'permissionId',
  otherKey: 'roleId',
  as: 'roles'
});

User.belongsToMany(Role, {
  through: UserRole,
  foreignKey: 'userId',
  otherKey: 'roleId',
  as: 'roles'
});
Role.belongsToMany(User, {
  through: UserRole,
  foreignKey: 'roleId',
  otherKey: 'userId',
  as: 'users'
});

// Badge / Badge Permission associations
OrgAccount.hasMany(Badge, { foreignKey: 'orgAccountId', as: 'badges' });
Badge.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Badge.hasMany(BadgePermission, { foreignKey: 'badgeId', as: 'permissions' });
BadgePermission.belongsTo(Badge, { foreignKey: 'badgeId', as: 'badge' });

User.belongsToMany(Badge, {
  through: StaffBadge,
  foreignKey: 'userId',
  otherKey: 'badgeId',
  as: 'badges'
});
Badge.belongsToMany(User, {
  through: StaffBadge,
  foreignKey: 'badgeId',
  otherKey: 'userId',
  as: 'users'
});

// Explicit associations for the junction model (needed for eager loading)
StaffBadge.belongsTo(Badge, { foreignKey: 'badgeId', as: 'badge' });
Badge.hasMany(StaffBadge, { foreignKey: 'badgeId', as: 'staffBadges' });
StaffBadge.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(StaffBadge, { foreignKey: 'userId', as: 'staffBadges' });

// Badge - Staff Assignments (for scoping)
Badge.hasMany(BadgeStaffAssignment, { foreignKey: 'badgeId', as: 'managedStaffAssignments' });
BadgeStaffAssignment.belongsTo(Badge, { foreignKey: 'badgeId', as: 'badge' });

User.hasMany(BadgeStaffAssignment, { foreignKey: 'staffUserId', as: 'badgeAssignments' });
BadgeStaffAssignment.belongsTo(User, { foreignKey: 'staffUserId', as: 'staff' });

// Asset Management associations - simplified
User.hasMany(Asset, { foreignKey: 'createdBy', as: 'createdAssets' });
User.hasMany(Asset, { foreignKey: 'updatedBy', as: 'updatedAssets' });
User.hasMany(Asset, { foreignKey: 'assignedTo', as: 'assignedAssets' });
Asset.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignedUser' });
Asset.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Asset.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });

Asset.hasMany(AssetAssignment, { foreignKey: 'assetId', as: 'assignments' });
AssetAssignment.belongsTo(Asset, { foreignKey: 'assetId', as: 'asset' });
User.hasMany(AssetAssignment, { foreignKey: 'assignedTo', as: 'assetAssignments' });
AssetAssignment.belongsTo(User, { foreignKey: 'assignedTo', as: 'assignedUser' });
User.hasMany(AssetAssignment, { foreignKey: 'assignedBy', as: 'assetAssignmentsMade' });
AssetAssignment.belongsTo(User, { foreignKey: 'assignedBy', as: 'assigningUser' });

Asset.hasMany(AssetMaintenance, { foreignKey: 'assetId', as: 'maintenanceRecords' });
AssetMaintenance.belongsTo(Asset, { foreignKey: 'assetId', as: 'asset' });
User.hasMany(AssetMaintenance, { foreignKey: 'performedBy', as: 'maintenancePerformed' });
AssetMaintenance.belongsTo(User, { foreignKey: 'performedBy', as: 'performingUser' });
User.hasMany(AssetMaintenance, { foreignKey: 'createdBy', as: 'maintenanceCreated' });
AssetMaintenance.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
User.hasMany(AssetMaintenance, { foreignKey: 'updatedBy', as: 'maintenanceUpdated' });
AssetMaintenance.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });

// StaffLoan associations
User.hasMany(StaffLoan, { foreignKey: 'staffId', as: 'loans' });
StaffLoan.belongsTo(User, { foreignKey: 'staffId', as: 'staffMember' });
User.hasMany(StaffLoan, { foreignKey: 'createdBy', as: 'loansCreated' });
StaffLoan.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
User.hasMany(StaffLoan, { foreignKey: 'updatedBy', as: 'loansUpdated' });
StaffLoan.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });

// Loan transactions associations
User.hasMany(Loan, { foreignKey: 'userId', as: 'loanTransactions' });
Loan.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Letter Management associations
OrgAccount.hasMany(LetterTemplate, { foreignKey: 'orgAccountId', as: 'letterTemplates' });
LetterTemplate.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(StaffLetter, { foreignKey: 'staffId', as: 'issuedLetters' });
StaffLetter.belongsTo(User, { foreignKey: 'staffId', as: 'staffMember' });

LetterTemplate.hasMany(StaffLetter, { foreignKey: 'letterTemplateId', as: 'issuedLetters' });
StaffLetter.belongsTo(LetterTemplate, { foreignKey: 'letterTemplateId', as: 'template' });

OrgAccount.hasMany(StaffLetter, { foreignKey: 'orgAccountId', as: 'staffLetters' });
StaffLetter.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(StaffLetter, { foreignKey: 'issuedBy', as: 'lettersIssuedBy' });
StaffLetter.belongsTo(User, { foreignKey: 'issuedBy', as: 'issuer' });

// Payroll associations
PayrollCycle.hasMany(PayrollLine, { foreignKey: 'cycleId', as: 'lines' });
PayrollLine.belongsTo(PayrollCycle, { foreignKey: 'cycleId', as: 'cycle' });
User.hasMany(PayrollLine, { foreignKey: 'userId', as: 'payrollLines' });
PayrollLine.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// FnF associations
FnFSetting.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.hasOne(FnFSetting, { foreignKey: 'orgAccountId', as: 'fnfSetting' });

FnFSettlement.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(FnFSettlement, { foreignKey: 'userId', as: 'fnfSettlements' });
FnFSettlement.belongsTo(User, { foreignKey: 'createdById', as: 'creator' });
FnFSettlement.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.hasMany(FnFSettlement, { foreignKey: 'orgAccountId', as: 'fnfSettlements' });

// Leave Encashment associations
User.hasMany(LeaveEncashment, { foreignKey: 'userId', as: 'leaveEncashments' });
LeaveEncashment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
User.hasMany(LeaveEncashment, { foreignKey: 'reviewedBy', as: 'reviewedEncashments' });
LeaveEncashment.belongsTo(User, { foreignKey: 'reviewedBy', as: 'reviewer' });
OrgAccount.hasMany(LeaveEncashment, { foreignKey: 'orgAccountId', as: 'leaveEncashments' });
LeaveEncashment.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });


// Activity associations
User.hasMany(Activity, { foreignKey: 'userId', as: 'activities' });
Activity.belongsTo(User, { foreignKey: 'userId', as: 'user' });
OrgAccount.hasMany(Activity, { foreignKey: 'orgAccountId', as: 'activities' });
Activity.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
Activity.belongsTo(User, { foreignKey: 'allocatedById', as: 'allocatedBy' });

// Meeting associations
User.hasMany(Meeting, { foreignKey: 'createdBy', as: 'createdMeetings' });
Meeting.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
OrgAccount.hasMany(Meeting, { foreignKey: 'orgAccountId', as: 'meetings' });
Meeting.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Meeting.belongsToMany(User, { through: MeetingAttendee, as: 'attendees', foreignKey: 'meetingId', otherKey: 'userId' });
User.belongsToMany(Meeting, { through: MeetingAttendee, as: 'attendingMeetings', foreignKey: 'userId', otherKey: 'meetingId' });

Meeting.hasMany(MeetingAttendee, { foreignKey: 'meetingId', as: 'attendeeRecords' });
MeetingAttendee.belongsTo(Meeting, { foreignKey: 'meetingId', as: 'meeting' });
User.hasMany(MeetingAttendee, { foreignKey: 'userId', as: 'meetingParticipations' });
MeetingAttendee.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Ticket associations
User.hasMany(Ticket, { foreignKey: 'allocatedBy', as: 'createdTickets' });
Ticket.belongsTo(User, { foreignKey: 'allocatedBy', as: 'creator' });
User.hasMany(Ticket, { foreignKey: 'allocatedTo', as: 'assignedTickets' });
Ticket.belongsTo(User, { foreignKey: 'allocatedTo', as: 'assignee' });
Ticket.belongsToMany(User, { through: TicketAssignee, as: 'assignedStaff', foreignKey: 'ticketId', otherKey: 'userId' });
User.belongsToMany(Ticket, { through: TicketAssignee, as: 'ticketsAssignedTo', foreignKey: 'userId', otherKey: 'ticketId' });
OrgAccount.hasMany(Ticket, { foreignKey: 'orgAccountId', as: 'tickets' });
Ticket.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
User.hasMany(Ticket, { foreignKey: 'updatedBy', as: 'updatedTickets' });
Ticket.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });

Activity.belongsTo(User, { foreignKey: 'closedById', as: 'closedBy' });
Ticket.belongsTo(User, { foreignKey: 'closedById', as: 'closedBy' });
Meeting.belongsTo(User, { foreignKey: 'closedById', as: 'closedBy' });
Activity.belongsTo(User, { as: 'transferredTo', foreignKey: 'transferredToId' });

// Ticket History associations
Ticket.hasMany(TicketHistory, { foreignKey: 'ticketId', as: 'history' });
TicketHistory.belongsTo(Ticket, { foreignKey: 'ticketId', as: 'ticket' });
TicketHistory.belongsTo(User, { foreignKey: 'updatedById', as: 'updater' });

// Activity History associations
Activity.hasMany(ActivityHistory, { foreignKey: 'activityId', as: 'history' });
ActivityHistory.belongsTo(Activity, { foreignKey: 'activityId', as: 'activity' });
ActivityHistory.belongsTo(User, { foreignKey: 'updatedById', as: 'updater' });

// Meeting History associations
Meeting.hasMany(MeetingHistory, { foreignKey: 'meetingId', as: 'history' });
MeetingHistory.belongsTo(Meeting, { foreignKey: 'meetingId', as: 'meeting' });
MeetingHistory.belongsTo(User, { foreignKey: 'updatedById', as: 'updater' });

// Task Observer associations
User.hasMany(TaskObserverMapping, { foreignKey: 'observerId', as: 'observerStaffMappings' });
TaskObserverMapping.belongsTo(User, { foreignKey: 'observerId', as: 'observer' });
User.hasMany(TaskObserverMapping, { foreignKey: 'staffId', as: 'staffObserverMappings' });
TaskObserverMapping.belongsTo(User, { foreignKey: 'staffId', as: 'staffMember' });
OrgAccount.hasMany(TaskObserverMapping, { foreignKey: 'orgAccountId', as: 'observerMappings' });
TaskObserverMapping.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

// Staff Roster associations
User.hasMany(StaffRoster, { foreignKey: 'userId', as: 'rosterEntries' });
StaffRoster.belongsTo(User, { foreignKey: 'userId', as: 'user' });
ShiftTemplate.hasMany(StaffRoster, { foreignKey: 'shiftTemplateId', as: 'rosterEntries' });
StaffRoster.belongsTo(ShiftTemplate, { foreignKey: 'shiftTemplateId', as: 'shiftTemplate' });
OrgAccount.hasMany(StaffRoster, { foreignKey: 'orgAccountId', as: 'rosterEntries' });
StaffRoster.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

// Staff Advance associations
User.hasMany(StaffAdvance, { foreignKey: 'staffId', as: 'advances' });
StaffAdvance.belongsTo(User, { foreignKey: 'staffId', as: 'staffMember' });
StaffAdvance.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

// Overtime Rule associations
OrgAccount.hasMany(OvertimeRule, { foreignKey: 'orgAccountId', as: 'overtimeRules' });
OvertimeRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.belongsTo(OvertimeRule, { foreignKey: 'overtimeRuleId', as: 'activeOvertimeRule', constraints: false });

Attendance.belongsTo(OvertimeRule, { foreignKey: 'overtimeRuleId', as: 'overtimeRule' });
OvertimeRule.hasMany(Attendance, { foreignKey: 'overtimeRuleId', as: 'attendanceRecords' });

User.hasMany(StaffOvertimeAssignment, { foreignKey: 'userId', as: 'overtimeAssignments' });
StaffOvertimeAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
OvertimeRule.hasMany(StaffOvertimeAssignment, { foreignKey: 'overtimeRuleId', as: 'assignments' });
StaffOvertimeAssignment.belongsTo(OvertimeRule, { foreignKey: 'overtimeRuleId', as: 'rule' });

// Early Exit Rule associations
OrgAccount.hasMany(EarlyExitRule, { foreignKey: 'orgAccountId', as: 'earlyExitRules' });
EarlyExitRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

OrgAccount.belongsTo(EarlyExitRule, { foreignKey: 'earlyExitRuleId', as: 'activeEarlyExitRule', constraints: false });

Attendance.belongsTo(EarlyExitRule, { foreignKey: 'earlyExitRuleId', as: 'earlyExitRule' });
EarlyExitRule.hasMany(Attendance, { foreignKey: 'earlyExitRuleId', as: 'attendanceRecords' });

User.hasMany(StaffEarlyExitAssignment, { foreignKey: 'userId', as: 'earlyExitAssignments' });
StaffEarlyExitAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
EarlyExitRule.hasMany(StaffEarlyExitAssignment, { foreignKey: 'earlyExitRuleId', as: 'assignments' });
StaffEarlyExitAssignment.belongsTo(EarlyExitRule, { foreignKey: 'earlyExitRuleId', as: 'rule' });

// Break Rule associations
OrgAccount.hasMany(BreakRule, { foreignKey: 'orgAccountId', as: 'breakRules' });
BreakRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.belongsTo(BreakRule, { foreignKey: 'breakRuleId', as: 'activeBreakRule', constraints: false });
Attendance.belongsTo(BreakRule, { foreignKey: 'breakRuleId', as: 'breakRule' });
BreakRule.hasMany(Attendance, { foreignKey: 'breakRuleId', as: 'attendanceRecords' });
User.hasMany(StaffBreakAssignment, { foreignKey: 'userId', as: 'breakAssignments' });
StaffBreakAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
BreakRule.hasMany(StaffBreakAssignment, { foreignKey: 'breakRuleId', as: 'assignments' });
StaffBreakAssignment.belongsTo(BreakRule, { foreignKey: 'breakRuleId', as: 'rule' });

// Early Overtime Rule associations
OrgAccount.hasMany(EarlyOvertimeRule, { foreignKey: 'orgAccountId', as: 'earlyOvertimeRules' });
EarlyOvertimeRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
OrgAccount.belongsTo(EarlyOvertimeRule, { foreignKey: 'earlyOvertimeRuleId', as: 'activeEarlyOvertimeRule', constraints: false });

Attendance.belongsTo(EarlyOvertimeRule, { foreignKey: 'earlyOvertimeRuleId', as: 'earlyOvertimeRule' });
EarlyOvertimeRule.hasMany(Attendance, { foreignKey: 'earlyOvertimeRuleId', as: 'attendanceRecords' });

User.hasMany(StaffEarlyOvertimeAssignment, { foreignKey: 'userId', as: 'earlyOvertimeAssignments' });
StaffEarlyOvertimeAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
EarlyOvertimeRule.hasMany(StaffEarlyOvertimeAssignment, { foreignKey: 'earlyOvertimeRuleId', as: 'assignments' });
StaffEarlyOvertimeAssignment.belongsTo(EarlyOvertimeRule, { foreignKey: 'earlyOvertimeRuleId', as: 'rule' });

// Late Punch-In Rule associations
OrgAccount.hasMany(LatePunchInRule, { foreignKey: 'orgAccountId', as: 'latePunchInRules' });
LatePunchInRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Attendance.belongsTo(LatePunchInRule, { foreignKey: 'latePunchInRuleId', as: 'latePunchInRule' });
LatePunchInRule.hasMany(Attendance, { foreignKey: 'latePunchInRuleId', as: 'attendanceRecords' });

User.hasMany(StaffLatePunchInAssignment, { foreignKey: 'userId', as: 'latePunchInAssignments' });
StaffLatePunchInAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
LatePunchInRule.hasMany(StaffLatePunchInAssignment, { foreignKey: 'latePunchInRuleId', as: 'assignments' });
StaffLatePunchInAssignment.belongsTo(LatePunchInRule, { foreignKey: 'latePunchInRuleId', as: 'rule' });

// Recruitment / ATS associations
OrgAccount.hasMany(JobPosting, { foreignKey: 'orgAccountId', as: 'jobPostings' });
JobPosting.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(JobPosting, { foreignKey: 'createdBy', as: 'createdJobs' });
JobPosting.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });

JobPosting.hasMany(Candidate, { foreignKey: 'jobId', as: 'Applicants' });
Candidate.belongsTo(JobPosting, { foreignKey: 'jobId', as: 'Job' });

OrgAccount.hasMany(Candidate, { foreignKey: 'orgAccountId', as: 'candidates' });
Candidate.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

Candidate.hasMany(Interview, { foreignKey: 'candidateId', as: 'interviews' });
Interview.belongsTo(Candidate, { foreignKey: 'candidateId', as: 'Candidate' });

User.hasMany(Interview, { foreignKey: 'interviewerId', as: 'scheduledInterviews' });
Interview.belongsTo(User, { foreignKey: 'interviewerId', as: 'Interviewer' });

// Social Network associations
OrgAccount.hasMany(SocialPost, { foreignKey: 'orgAccountId', as: 'posts' });
SocialPost.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(SocialPost, { foreignKey: 'userId', as: 'posts' });
SocialPost.belongsTo(User, { foreignKey: 'userId', as: 'user' });

SocialPost.hasMany(SocialLike, { foreignKey: 'postId', as: 'likes' });
SocialLike.belongsTo(SocialPost, { foreignKey: 'postId', as: 'post' });

User.hasMany(SocialLike, { foreignKey: 'userId', as: 'postLikes' });
SocialLike.belongsTo(User, { foreignKey: 'userId', as: 'user' });

SocialPost.hasMany(SocialComment, { foreignKey: 'postId', as: 'comments' });
SocialComment.belongsTo(SocialPost, { foreignKey: 'postId', as: 'post' });

User.hasMany(SocialComment, { foreignKey: 'userId', as: 'postComments' });
SocialComment.belongsTo(User, { foreignKey: 'userId', as: 'user' });

// Self-association for replies
SocialComment.hasMany(SocialComment, { foreignKey: 'parentId', as: 'replies' });
SocialComment.belongsTo(SocialComment, { foreignKey: 'parentId', as: 'parent' });

// Tenure Bonus associations
OrgAccount.hasMany(TenureBonusRule, { foreignKey: 'orgAccountId', as: 'tenureBonusRules' });
TenureBonusRule.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });

User.hasMany(StaffTenureBonusAssignment, { foreignKey: 'userId', as: 'tenureBonusAssignments' });
StaffTenureBonusAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });

TenureBonusRule.hasMany(StaffTenureBonusAssignment, { foreignKey: 'tenureBonusRuleId', as: 'assignments' });
StaffTenureBonusAssignment.belongsTo(TenureBonusRule, { foreignKey: 'tenureBonusRuleId', as: 'rule' });

// Holiday Work Pay Rule associations
User.hasMany(StaffHolidayWorkPayAssignment, { foreignKey: 'userId', as: 'holidayWorkPayAssignments' });
StaffHolidayWorkPayAssignment.belongsTo(User, { foreignKey: 'userId', as: 'user' });
HolidayWorkPayRule.hasMany(StaffHolidayWorkPayAssignment, { foreignKey: 'ruleId', as: 'assignments' });
StaffHolidayWorkPayAssignment.belongsTo(HolidayWorkPayRule, { foreignKey: 'ruleId', as: 'rule' });

// Lead associations
Lead.belongsTo(User, { as: 'creator', foreignKey: 'createdBy' });
User.hasMany(Lead, { as: 'leads', foreignKey: 'createdBy' });

// OrgAccount creator associations
OrgAccount.belongsTo(User, { as: 'creator', foreignKey: 'createdBy' });
User.hasMany(OrgAccount, { as: 'createdOrgs', foreignKey: 'createdBy' });

// Shift Rotation associations
OrgAccount.hasMany(ShiftRotationGroup, { foreignKey: 'orgAccountId', as: 'shiftRotationGroups' });
ShiftRotationGroup.belongsTo(OrgAccount, { foreignKey: 'orgAccountId', as: 'orgAccount' });
ShiftRotationGroup.hasMany(User, { foreignKey: 'shiftRotationGroupId', as: 'staff' });
User.belongsTo(ShiftRotationGroup, { foreignKey: 'shiftRotationGroupId', as: 'rotationGroup' });
ShiftRotationGroup.hasOne(ShiftRotationRule, { foreignKey: 'shiftRotationGroupId', as: 'rule' });
ShiftRotationRule.belongsTo(ShiftRotationGroup, { foreignKey: 'shiftRotationGroupId', as: 'group' });
ShiftRotationRule.belongsTo(ShiftTemplate, { foreignKey: 'startShiftTemplateId', as: 'startShift' });
ShiftRotationRule.belongsTo(ShiftTemplate, { foreignKey: 'alternateShiftTemplateId', as: 'alternateShift' });

// Database Schema Fix: Remove restrictive global unique constraints (after DB auth)
async function runAggressiveSchemaFix() {
  try {
    console.log('[DB FIX] Starting aggressive schema repair script...');
    
    // Fix 1: Drop restrictive phone unique constraints on users table
    const phoneIndexes = ['uniq_users_phone', 'users_phone_unique', 'phone_UNIQUE'];
    for (const idxName of phoneIndexes) {
      try {
        await sequelize.query(`ALTER TABLE users DROP INDEX ${idxName}`);
        console.log(`[DB FIX] Successfully dropped index: users.${idxName}`);
      } catch (e) {
        // Ignore errors (like index doesn't exist)
      }
    }

    // Fix 2: Drop restrictive key unique constraints on app_settings table
    const appSettingsIndexes = ['idx_app_settings_key', 'app_settings_key_unique', 'key_UNIQUE'];
    for (const idxName of appSettingsIndexes) {
      try {
        await sequelize.query(`ALTER TABLE app_settings DROP INDEX ${idxName}`);
        console.log(`[DB FIX] Successfully dropped index: app_settings.${idxName}`);
      } catch (e) {
        // Ignore
      }
    }

    // Fix 3: Dynamic columns for travel details in expense_claims
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN travelFrom VARCHAR(255) NULL`);
      console.log('[DB FIX] Successfully added column travelFrom to expense_claims');
    } catch (e) {
      // Ignore if column already exists
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN travelTo VARCHAR(255) NULL`);
      console.log('[DB FIX] Successfully added column travelTo to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN mode VARCHAR(255) NULL`);
      console.log('[DB FIX] Successfully added column mode to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN items JSON NULL`);
      console.log('[DB FIX] Successfully added column items to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN paid_amount DECIMAL(12, 2) NOT NULL DEFAULT 0`);
      console.log('[DB FIX] Successfully added column paid_amount to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN paid_at DATETIME NULL`);
      console.log('[DB FIX] Successfully added column paid_at to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE expense_claims ADD COLUMN payments JSON NULL`);
      console.log('[DB FIX] Successfully added column payments to expense_claims');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE leave_template_categories ADD COLUMN max_leave_per_month DECIMAL(10, 2) NULL DEFAULT NULL`);
      console.log('[DB FIX] Successfully added column max_leave_per_month to leave_template_categories');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE leave_template_categories ADD COLUMN accumulation TINYINT(1) NOT NULL DEFAULT 0`);
      console.log('[DB FIX] Successfully added column accumulation to leave_template_categories');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE leave_requests ADD COLUMN attachment TEXT NULL DEFAULT NULL`);
      console.log('[DB FIX] Successfully added column attachment to leave_requests');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE leave_balances ADD COLUMN opening_used DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER used`);
      console.log('[DB FIX] Successfully added column opening_used to leave_balances');
    } catch (e) {
      // Ignore
    }
    try {
      await sequelize.query(`ALTER TABLE org_business_info ADD COLUMN signature_url TEXT NULL DEFAULT NULL`);
      console.log('[DB FIX] Successfully added column signature_url to org_business_info');
    } catch (e) {
      // Ignore if already exists
    }
    try {
      await sequelize.query(`ALTER TABLE pms_appraisal_cycles ADD COLUMN management_approval_deadline DATE NULL`);
    } catch (e) {
      // Ignore if already exists
    }
    try {
      await sequelize.query(`ALTER TABLE pms_appraisal_cycles ADD COLUMN salary_revision_effective_date DATE NULL`);
    } catch (e) {
      // Ignore if already exists
    }

    try {
      await sequelize.query(`ALTER TABLE pms_kra_templates ADD COLUMN kra_code VARCHAR(100) NULL`);
      console.log('[DB FIX] Successfully added column kra_code to pms_kra_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kra_templates ADD COLUMN performance_direction VARCHAR(50) NOT NULL DEFAULT 'Higher is Better'`);
      console.log('[DB FIX] Successfully added column performance_direction to pms_kra_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kra_templates ADD COLUMN status VARCHAR(50) NOT NULL DEFAULT 'Active'`);
      console.log('[DB FIX] Successfully added column status to pms_kra_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE users ADD COLUMN expense_backdate_days INT NULL DEFAULT NULL`);
      console.log('[DB FIX] Successfully added column expense_backdate_days to users');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kra_templates ADD COLUMN effective_from DATE NULL`);
      console.log('[DB FIX] Successfully added column effective_from to pms_kra_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kra_templates ADD COLUMN effective_to DATE NULL`);
      console.log('[DB FIX] Successfully added column effective_to to pms_kra_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kpi_templates ADD COLUMN min_target VARCHAR(255) NULL`);
      console.log('[DB FIX] Successfully added column min_target to pms_kpi_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kpi_templates ADD COLUMN max_target VARCHAR(255) NULL`);
      console.log('[DB FIX] Successfully added column max_target to pms_kpi_templates');
    } catch (e) {}

    try {
      await sequelize.query(`ALTER TABLE pms_kpi_templates ADD COLUMN performance_direction VARCHAR(50) NULL DEFAULT 'Higher is Better'`);
      console.log('[DB FIX] Successfully added column performance_direction to pms_kpi_templates');
    } catch (e) {}
    
    console.log('[DB FIX] Schema repair script finished.');
  } catch (err) {
    console.error('[DB FIX] Schema repair script error:', err.message);
  }
}

module.exports = {
  runAggressiveSchemaFix,
  sequelize,
  User,
  StaffProfile,
  Attendance,
  LeaveRequest,
  LeaveTemplate,
  LeaveTemplateCategory,
  StaffLeaveAssignment,
  LeaveBalance,
  AppSetting,
  DocumentType,
  StaffDocument,
  ExpenseClaim,
  Appraisal,
  Rating,
  ShiftTemplate,
  ShiftBreak,
  ShiftRotationalSlot,
  StaffShiftAssignment,
  HolidayTemplate,
  HolidayDate,
  StaffHolidayAssignment,
  SalarySetting,
  SalaryAccess,
  SalaryTemplate,
  StaffSalaryAssignment,
  AttendanceTemplate,
  StaffAttendanceAssignment,
  SalesVisit,
  SalesVisitAttachment,

  OrgAccount,
  ChannelPartner,
  Plan,
  Subscription,
  Role,
  Permission,
  RolePermission,
  UserRole,
  Badge,
  BadgePermission,
  StaffBadge,
  BadgeStaffAssignment,

  AssignedJob,
  Client,
  SalesTarget,
  Order,
  OrderItem,
  Ticket,
  TicketHistory,
  TicketAssignee,
  Asset,
  OrderProduct,
  StaffOrderProduct,
  IncentiveTarget,
  Site,
  WorkUnit,
  Route,
  RouteStop,
  StaffRouteAssignment,
  RouteStopCheckin,
  SiteCheckpoint,
  PatrolLog,
  AIAnomaly,
  ReliabilityScore,
  SalaryForecast,
  OtpVerify,
  BusinessFunction,
  BusinessFunctionValue,
  WeeklyOffTemplate,
  StaffWeeklyOffAssignment,
  OrgBrand,
  OrgBankAccount,
  OrgKyb,
  OrgBusinessInfo,
  GeofenceTemplate,
  GeofenceSite,
  StaffGeofenceAssignment,
  LocationPing,
  DeviceInfo,
  PayrollCycle,
  PayrollLine,
  FnFSetting,
  FnFSettlement,
  Asset,
  AssetAssignment,
  AssetMaintenance,
  StaffLoan, Loan, LetterTemplate, StaffLetter, SalesIncentiveRule, StaffIncentiveRule, StaffSalesIncentive,
  AttendanceAutomationRule,
  LeaveEncashment,
  Activity,
  ActivityTitle,
  Meeting,
  MeetingAttendee,
  Ticket,
  TaskObserverMapping,
  ActivityHistory,
  MeetingHistory,
  StaffRoster,
  StaffAdvance,
  OvertimeRule,
  StaffOvertimeAssignment,
  EarlyExitRule,
  StaffEarlyExitAssignment,
  BreakRule,
  StaffBreakAssignment,
  EarlyOvertimeRule,
  StaffEarlyOvertimeAssignment,
  LatePunchInRule,
  StaffLatePunchInAssignment,
  JobPosting,
  Candidate,
  Interview,
  MailCampaign,
  MailQueue,
  SocialPost,
  SocialLike,
  SocialComment,
  TenureBonusRule,
  StaffTenureBonusAssignment,
  Lead,
  LeadConfig,
  HolidayWorkPayRule,
  StaffHolidayWorkPayAssignment,
  ClientAssignment,
  Notification,
  AuditLog,
  RefreshToken,
  ShiftRotationGroup,
  ShiftRotationRule,
  BiometricPunch,
  OrgAddonSetting,
  AttendancePunch,
  AttendanceRegularization,
  LatePunchApproval,
  OutdoorDutyRequest,
  StaffRosterChangeRequest,
  PmsAppraisalCycle,
  PmsKraTemplate,
  PmsKpiTemplate,
  PmsGoal,
  PmsRatingScale,
  PmsSelfAppraisal,
  PmsCompetency,
  PmsCompetencyAssessment,
  PmsSalaryRevision,
  TeamAssignment,
  BlogCategory,
  Blog,
  VideoCategory,
  VideoTutorial,
};
