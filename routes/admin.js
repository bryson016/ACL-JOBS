/**
 * Admin routes for Advenware Admin ↔ ACL Jobs.
 *
 * These endpoints power the Advenware Admin dashboard. They are mounted
 * under `/api/admin/*` and EVERY route requires an authenticated user
 * whose role is "admin" (verified on the backend via requireRole).
 *
 * Design rules:
 *   - One backend, one database: all handlers use the shared Prisma
 *     client from ../config/database. No new DB is introduced.
 *   - Reuse existing models (users, companies, jobs, applications,
 *     notifications, interviews). The only new models are audit_logs
 *     and platform_settings (additive; see prisma/schema.prisma).
 *   - Audit logging is best-effort: a failure to write an audit row
 *     (e.g. the table not migrated yet) never breaks the response.
 */

const express = require('express');
const bcrypt = require('bcrypt');
const {
  sendSuccess,
  sendError,
  getInput,
  getClientIp,
  isValidEmail,
  isValidPassword,
  isValidUsername,
  parseJsonField,
} = require('../config/functions');
const { requireRole } = require('../config/auth');
const { prisma, transaction } = require('../config/database');

const router = express.Router();

// Every admin endpoint requires an authenticated administrator.
router.use(async (req, res, next) => {
  const user = await requireRole(req, res, 'admin');
  if (!user) return;
  req.admin = user;
  next();
});

/**
 * Best-effort audit log writer. Never throws.
 */
async function writeAudit(adminId, action, entity, entityId, details, ip) {
  try {
    await prisma.audit_logs.create({
      data: {
        admin_id: Number(adminId),
        action,
        entity: entity || null,
        entity_id:
          entityId === undefined || entityId === null
            ? null
            : Number(entityId),
        details:
          details !== undefined && details !== null
            ? typeof details === 'string'
              ? details
              : JSON.stringify(details)
            : null,
        ip: ip || null,
      },
    });
  } catch (err) {
    console.warn('[admin] audit log skipped:', err.message);
  }
}

function parsePagination(req) {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(
    100,
    Math.max(1, parseInt(req.query.limit || '20', 10))
  );
  return { page, limit, offset: (page - 1) * limit };
}

function roleToLabel(role) {
  switch (role) {
    case 'job_seeker':
      return 'Job Seeker';
    case 'employer':
      return 'Employer';
    case 'admin':
      return 'Admin';
    default:
      return role;
  }
}

// ============================================================
// Users (all roles) with profile + activity counts
//   GET /api/admin/users?role=&status=&search=&page=&limit=
// ============================================================
router.get('/users', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const role = String(req.query.role || '').trim();
    const status = String(req.query.status || '').trim(); // 'active' | 'inactive'
    const search = String(req.query.search || '').trim();

    const where = { AND: [] };
    if (role) where.AND.push({ role });
    if (status === 'active') where.AND.push({ is_active: 1 });
    if (status === 'inactive' || status === 'suspended')
      where.AND.push({ is_active: 0 });
    if (search) {
      where.AND.push({
        OR: [
          { username: { contains: search } },
          { email: { contains: search } },
          { profile: { full_name: { contains: search } } },
        ],
      });
    }
    if (where.AND.length === 0) delete where.AND;

    const [total, rows] = await Promise.all([
      prisma.users.count({ where }),
      prisma.users.findMany({
        where,
        include: {
          profile: true,
          _count: { select: { applications: true, interviews: true, notifications: true } },
          company: { select: { id: true, name: true } },
        },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);

    const users = rows.map((u) => ({
      id: Number(u.id),
      username: u.username,
      email: u.email,
      full_name: u.profile?.full_name || null,
      phone: u.profile?.phone || null,
      location: u.profile?.location || null,
      bio: u.profile?.bio || null,
      skills: parseJsonField(u.profile?.skills) || [],
      education: parseJsonField(u.profile?.education) || [],
      experience: parseJsonField(u.profile?.experience) || [],
      professional_title: u.profile?.professional_title || null,
      years_of_experience: u.profile?.years_of_experience || null,
      employment_type: u.profile?.employment_type || null,
      work_preference: u.profile?.work_preference || null,
      expected_salary: u.profile?.expected_salary || null,
      career_objective: u.profile?.career_objective || null,
      profile_photo: u.profile?.profile_photo || null,
      cv_url: u.profile?.cv_url || null,
      profile_completion: Number(u.profile?.profile_completion || 0),
      role: u.role,
      role_label: roleToLabel(u.role),
      status: u.is_active ? 'Active' : 'Inactive',
      is_active: Boolean(u.is_active),
      applications: Number(u._count?.applications || 0),
      saved_jobs: 0, // saved_jobs relation not available on users model
      interviews: Number(u._count?.interviews || 0),
      notifications: Number(u._count?.notifications || 0),
      has_company: Boolean(u.company),
      company_name: u.company?.name || null,
      created_at: u.created_at,
      updated_at: u.updated_at,
    }));

    return sendSuccess(
      res,
      { users, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } },
      'Users retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] list users failed:', err.message);
    return sendError(res, 'An error occurred while retrieving users.', 500);
  }
});

// ============================================================
// User detail (full profile + related records)
//   GET /api/admin/users/:id
// ============================================================
router.get('/users/:id', async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    if (userId <= 0) return sendError(res, 'A valid user ID is required.', 400);

    const user = await prisma.users.findUnique({
      where: { id: userId },
      include: {
        profile: true,
        company: { select: { id: true, name: true, slug: true, industry: true, logo: true } },
        applications: {
          include: {
            job: {
              select: {
                id: true,
                title: true,
                location: true,
                employment_type: true,
                salary: true,
                company: { select: { name: true, logo: true } },
              },
            },
          },
          orderBy: { applied_at: 'desc' },
        },
        interviews: {
          include: {
            job: { select: { id: true, title: true, company: { select: { name: true } } } },
            company: { select: { id: true, name: true, logo: true } },
          },
          orderBy: { scheduled_at: 'desc' },
        },
        notifications: {
          include: {
            sender: { select: { id: true, username: true, email: true, profile: { select: { full_name: true } } } },
          },
          orderBy: { created_at: 'desc' },
          take: 50,
        },
        _count: {
          select: {
            applications: true,
            interviews: true,
            notifications: true,
          },
        },
      },
    });

    if (!user) return sendError(res, 'User not found.', 404);

    // Parse JSON fields from profile
    const parseJson = (val) => {
      if (!val) return [];
      try {
        return JSON.parse(val);
      } catch {
        return [];
      }
    };

    const profile = user.profile ? {
      full_name: user.profile.full_name,
      username: user.profile.username,
      email: user.profile.email,
      phone: user.profile.phone,
      location: user.profile.location,
      bio: user.profile.bio,
      skills: parseJson(user.profile.skills),
      education: parseJson(user.profile.education),
      experience: parseJson(user.profile.experience),
      professional_title: user.profile.professional_title,
      years_of_experience: user.profile.years_of_experience,
      employment_type: user.profile.employment_type,
      work_preference: user.profile.work_preference,
      expected_salary: user.profile.expected_salary,
      career_objective: user.profile.career_objective,
      profile_photo: user.profile.profile_photo,
      cv_url: user.profile.cv_url,
      profile_completion: Number(user.profile.profile_completion || 0),
      created_at: user.profile.created_at,
      updated_at: user.profile.updated_at,
    } : null;

    const applications = user.applications.map((a) => ({
      id: Number(a.id),
      job_id: Number(a.job_id),
      job_title: a.job?.title || null,
      company_name: a.job?.company?.name || null,
      company_logo: a.job?.company?.logo || null,
      location: a.job?.location || null,
      employment_type: a.job?.employment_type || null,
      salary: a.job?.salary || null,
      status: a.status,
      cover_letter: a.cover_letter,
      cv_url: a.cv_url,
      applied_at: a.applied_at,
      updated_at: a.updated_at,
    }));

    const interviews = user.interviews.map((i) => ({
      id: Number(i.id),
      application_id: Number(i.application_id),
      job_id: Number(i.job_id),
      job_title: i.job?.title || null,
      company_id: Number(i.company_id),
      company_name: i.company?.name || null,
      company_logo: i.company?.logo || null,
      title: i.title,
      description: i.description,
      scheduled_at: i.scheduled_at,
      duration: Number(i.duration || 0),
      location: i.location,
      meeting_link: i.meeting_link,
      status: i.status,
      notes: i.notes,
      created_at: i.created_at,
      updated_at: i.updated_at,
    }));

    // saved_jobs relation not available on users model in current schema
    const savedJobs = [];

    const notifications = user.notifications.map((n) => ({
      id: Number(n.id),
      type: n.type,
      title: n.title,
      message: n.message,
      data: n.data,
      is_read: Boolean(n.is_read),
      sender: n.sender ? {
        id: Number(n.sender.id),
        username: n.sender.username,
        email: n.sender.email,
        full_name: n.sender.profile?.full_name || null,
      } : null,
      created_at: n.created_at,
      updated_at: n.updated_at,
    }));

    return sendSuccess(
      res,
      {
        user: {
          id: Number(user.id),
          username: user.username,
          email: user.email,
          role: user.role,
          role_label: roleToLabel(user.role),
          status: user.is_active ? 'Active' : 'Inactive',
          is_active: Boolean(user.is_active),
          created_at: user.created_at,
          updated_at: user.updated_at,
        },
        profile,
        company: user.company,
        applications,
        interviews,
        saved_jobs: savedJobs,
        notifications,
        counts: {
          applications: Number(user._count?.applications || 0),
          saved_jobs: 0, // saved_jobs relation not available on users model in current schema
          interviews: Number(user._count?.interviews || 0),
          notifications: Number(user._count?.notifications || 0),
        },
      },
      'User detail retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] user detail failed:', err.message);
    return sendError(res, 'An error occurred while retrieving user detail.', 500);
  }
});

// ============================================================
// Employers (companies + owner + job counts)
//   GET /api/admin/employers?search=&status=&page=&limit=
// ============================================================
router.get('/employers', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();

    const where = { AND: [] };
    if (search) {
      where.AND.push({
        OR: [
          { name: { contains: search } },
          { email: { contains: search } },
          { user: { email: { contains: search } } },
        ],
      });
    }
    if (status === 'active') where.AND.push({ is_active: 1 });
    if (status === 'inactive' || status === 'suspended')
      where.AND.push({ is_active: 0 });
    if (where.AND.length === 0) delete where.AND;

    const [total, rows] = await Promise.all([
      prisma.companies.count({ where }),
      prisma.companies.findMany({
        where,
        include: {
          user: { select: { id: true, username: true, email: true, is_active: true } },
          _count: { select: { jobs: true } },
        },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);

    const employers = rows.map((c) => ({
      id: Number(c.id),
      user_id: Number(c.user_id),
      name: c.name,
      slug: c.slug,
      email: c.email || c.user?.email || null,
      industry: c.industry || null,
      logo: c.logo || null,
      owner_username: c.user?.username || null,
      jobs_posted: Number(c._count?.jobs || 0),
      status: c.is_active && c.user?.is_active ? 'Active' : 'Inactive',
      is_active: Boolean(c.is_active && c.user?.is_active),
      created_at: c.created_at,
    }));

    return sendSuccess(
      res,
      { employers, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } },
      'Employers retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] list employers failed:', err.message);
    return sendError(res, 'An error occurred while retrieving employers.', 500);
  }
});

// ============================================================
// Applications (all, with applicant + job/company)
//   GET /api/admin/applications?status=&search=&page=&limit=
// ============================================================
router.get('/applications', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const status = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();

    const where = {};
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { job: { title: { contains: search } } },
        { user: { email: { contains: search } } },
        { user: { profile: { full_name: { contains: search } } } },
      ];
    }

    const [total, rows] = await Promise.all([
      prisma.applications.count({ where }),
      prisma.applications.findMany({
        where,
        include: {
          user: { select: { id: true, username: true, email: true, profile: { select: { full_name: true } } } },
          job: {
            select: {
              id: true,
              title: true,
              company: { select: { name: true } },
            },
          },
        },
        orderBy: { applied_at: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);

    const applications = rows.map((a) => ({
      id: Number(a.id),
      user_id: Number(a.user_id),
      applicant_name: a.user?.profile?.full_name || a.user?.username || null,
      applicant_email: a.user?.email || null,
      job_id: Number(a.job_id),
      job_title: a.job?.title || null,
      company_name: a.job?.company?.name || null,
      status: a.status,
      applied_at: a.applied_at,
      updated_at: a.updated_at,
    }));

    return sendSuccess(
      res,
      { applications, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } },
      'Applications retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] list applications failed:', err.message);
    return sendError(res, 'An error occurred while retrieving applications.', 500);
  }
});

// ============================================================
// Categories (derived from jobs.category — no new table)
//   GET /api/admin/categories
// ============================================================
router.get('/categories', async (req, res) => {
  try {
    const grouped = await prisma.jobs.groupBy({
      by: ['category'],
      _count: { _all: true },
    });
    const total = grouped.reduce((s, g) => s + Number(g._count._all), 0);
    const palette = ['#2563eb', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe', '#dbeafe'];
    const categories = grouped
      .filter((g) => g.category)
      .map((g, i) => ({
        name: g.category,
        jobs: Number(g._count._all),
        percentage: total ? Math.round((Number(g._count._all) / total) * 100) : 0,
        color: palette[i % palette.length],
      }))
      .sort((a, b) => b.jobs - a.jobs);

    return sendSuccess(res, { categories, total_jobs: total }, 'Categories retrieved successfully');
  } catch (err) {
    console.error('[admin] categories failed:', err.message);
    return sendError(res, 'An error occurred while retrieving categories.', 500);
  }
});

// ============================================================
// Notifications — admin overview (all) + broadcast
//   GET  /api/admin/notifications?page=&limit=
//   POST /api/admin/notifications  { title, message, type, audience }
// ============================================================
router.get('/notifications', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const [total, rows] = await Promise.all([
      prisma.notifications.count(),
      prisma.notifications.findMany({
        include: { recipient: { select: { id: true, username: true, email: true } } },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);
    const notifications = rows.map((n) => ({
      id: Number(n.id),
      user_id: Number(n.user_id),
      recipient: n.recipient?.email || n.recipient?.username || null,
      type: n.type,
      title: n.title,
      message: n.message,
      is_read: Boolean(n.is_read),
      created_at: n.created_at,
    }));
    return sendSuccess(
      res,
      { notifications, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } },
      'Notifications retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] list notifications failed:', err.message);
    return sendError(res, 'An error occurred while retrieving notifications.', 500);
  }
});

router.post('/notifications', async (req, res) => {
  const input = getInput(req);
  if (!input.title || !input.message) {
    return sendError(res, 'Title and message are required.', 422);
  }
  try {
    const audience = String(input.audience || 'all'); // all | job_seeker | employer
    const roleWhere = audience === 'all' ? {} : { role: audience };
    const recipients = await prisma.users.findMany({
      where: { is_active: 1, ...roleWhere },
      select: { id: true },
    });

    if (recipients.length === 0) {
      return sendError(res, 'No recipients found for this audience.', 404);
    }

    await prisma.$transaction(
      recipients.map((r) =>
        prisma.notifications.create({
          data: {
            user_id: r.id,
            type: input.type || 'admin_announcement',
            title: input.title,
            message: input.message,
          },
        })
      )
    );

    await writeAudit(
      req.admin.user_id,
      'notification.broadcast',
      'notifications',
      null,
      { audience, recipients: recipients.length, title: input.title },
      getClientIp(req)
    );

    return sendSuccess(
      res,
      { sent: recipients.length },
      'Notification broadcast successfully',
      201
    );
  } catch (err) {
    console.error('[admin] broadcast notification failed:', err.message);
    return sendError(res, 'An error occurred while sending the notification.', 500);
  }
});

// ============================================================
// Reports / analytics
//   GET /api/admin/reports
// ============================================================
router.get('/reports', async (req, res) => {
  try {
    const [
      totalUsers,
      jobSeekers,
      employers,
      totalJobs,
      activeJobs,
      totalApplications,
      pendingApplications,
      interviews,
      topEmployersRaw,
      categoryRaw,
      appsByMonthRaw,
    ] = await Promise.all([
      prisma.users.count(),
      prisma.users.count({ where: { role: 'job_seeker' } }),
      prisma.users.count({ where: { role: 'employer' } }),
      prisma.jobs.count(),
      prisma.jobs.count({ where: { status: 'active' } }),
      prisma.applications.count(),
      prisma.applications.count({ where: { status: 'pending' } }),
      prisma.interviews.count(),
      prisma.companies.findMany({
        select: { name: true, _count: { select: { jobs: true } } },
        orderBy: { jobs: { _count: 'desc' } },
        take: 5,
      }),
      prisma.jobs.groupBy({ by: ['category'], _count: { _all: true } }),
      prisma.applications.findMany({
        select: { applied_at: true },
        orderBy: { applied_at: 'asc' },
      }),
    ]);

    // Applications per calendar month (last 8 months with data).
    const monthMap = new Map();
    for (const a of appsByMonthRaw) {
      const d = new Date(a.applied_at);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      monthMap.set(key, (monthMap.get(key) || 0) + 1);
    }
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const applicationsOverview = Array.from(monthMap.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(-8)
      .map(([key, count]) => {
        const [y, m] = key.split('-');
        return { month: `${monthNames[Number(m) - 1]} ${y}`, applications: count };
      });

    const totalCategorized = categoryRaw.reduce((s, g) => s + Number(g._count._all), 0);
    const palette = ['#2563eb', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe', '#dbeafe'];
    const jobCategories = categoryRaw
      .filter((g) => g.category)
      .map((g, i) => ({
        name: g.category,
        jobs: Number(g._count._all),
        percentage: totalCategorized ? Math.round((Number(g._count._all) / totalCategorized) * 100) : 0,
        color: palette[i % palette.length],
      }))
      .sort((a, b) => b.jobs - a.jobs);

    const topEmployers = topEmployersRaw.map((c) => ({
      name: c.name,
      jobs: Number(c._count?.jobs || 0),
    }));

    return sendSuccess(
      res,
      {
        totals: {
          total_users: Number(totalUsers),
          job_seekers: Number(jobSeekers),
          employers: Number(employers),
          total_jobs: Number(totalJobs),
          active_jobs: Number(activeJobs),
          total_applications: Number(totalApplications),
          pending_applications: Number(pendingApplications),
          interviews: Number(interviews),
        },
        applicationsOverview,
        jobCategories,
        topEmployers,
      },
      'Reports retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] reports failed:', err.message);
    return sendError(res, 'An error occurred while generating reports.', 500);
  }
});

// ============================================================
// Audit logs
//   GET /api/admin/audit-logs?page=&limit=
// ============================================================
router.get('/audit-logs', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const [total, rows] = await Promise.all([
      prisma.audit_logs.count(),
      prisma.audit_logs.findMany({
        include: { admin: { select: { id: true, username: true, email: true } } },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);
    const logs = rows.map((l) => ({
      id: Number(l.id),
      admin_id: Number(l.admin_id),
      admin: l.admin?.email || l.admin?.username || null,
      action: l.action,
      entity: l.entity || null,
      entity_id: l.entity_id ?? null,
      details: l.details || null,
      ip: l.ip || null,
      created_at: l.created_at,
    }));
    return sendSuccess(
      res,
      { logs, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } },
      'Audit logs retrieved successfully'
    );
  } catch (err) {
    console.error('[admin] audit logs failed:', err.message);
    return sendError(res, 'An error occurred while retrieving audit logs.', 500);
  }
});

// ============================================================
// Admin accounts
//   GET /api/admin/admins
// ============================================================
router.get('/admins', async (req, res) => {
  try {
    const rows = await prisma.users.findMany({
      where: { role: 'admin' },
      include: { profile: true },
      orderBy: { created_at: 'desc' },
    });
    const admins = rows.map((u) => ({
      id: Number(u.id),
      username: u.username,
      email: u.email,
      full_name: u.profile?.full_name || null,
      role: 'Admin',
      role_label: 'Admin',
      status: u.is_active ? 'Active' : 'Inactive',
      is_active: Boolean(u.is_active),
      created_at: u.created_at,
    }));
    return sendSuccess(res, { admins }, 'Administrators retrieved successfully');
  } catch (err) {
    console.error('[admin] admins failed:', err.message);
    return sendError(res, 'An error occurred while retrieving administrators.', 500);
  }
});

// ============================================================
// Create a new administrator (admin-only; no public registration)
//   POST /api/admin/admins  { full_name, username, email, password }
// ============================================================
router.post('/admins', async (req, res) => {
  const input = getInput(req);
  const errors = {};

  if (!input.full_name) errors.full_name = 'Full name is required.';
  if (!input.username) {
    errors.username = 'Username is required.';
  } else if (!isValidUsername(input.username)) {
    errors.username =
      'Username must be 3-50 characters (letters, numbers, underscores).';
  }
  if (!input.email) {
    errors.email = 'Email is required.';
  } else if (!isValidEmail(input.email)) {
    errors.email = 'Please enter a valid email address.';
  }
  if (!input.password) {
    errors.password = 'Password is required.';
  } else if (!isValidPassword(input.password)) {
    errors.password = 'Password must be at least 6 characters.';
  }

  if (Object.keys(errors).length > 0) {
    return sendError(res, 'Validation failed.', 422, errors);
  }

  const email = String(input.email).toLowerCase().trim();

  try {
    const dupeEmail = await prisma.users.findFirst({
      where: { email },
      select: { id: true },
    });
    if (dupeEmail) {
      return sendError(res, 'An account with this email already exists.', 409);
    }
    const dupeUsername = await prisma.users.findFirst({
      where: { username: String(input.username) },
      select: { id: true },
    });
    if (dupeUsername) {
      return sendError(res, 'This username is already taken.', 409);
    }

    const passwordHash = await bcrypt.hash(String(input.password), 10);

    const created = await transaction(async (tx) => {
      const user = await tx.users.create({
        data: {
          username: input.username,
          email,
          password: passwordHash,
          role: 'admin',
          is_active: 1,
        },
      });
      await tx.profiles.create({
        data: {
          user_id: user.id,
          full_name: input.full_name,
          username: input.username,
          email,
        },
      });
      return user;
    });

    await writeAudit(
      req.admin.user_id,
      'admin.create',
      'users',
      created.id,
      { email, full_name: input.full_name },
      getClientIp(req)
    );

    return sendSuccess(
      res,
      {
        admin: {
          id: Number(created.id),
          username: created.username,
          email: created.email,
          full_name: input.full_name,
          role: 'Admin',
          status: 'Active',
          created_at: created.created_at,
        },
      },
      'Administrator created successfully',
      201
    );
  } catch (err) {
    if (err.code === 'P2002') {
      return sendError(res, 'An account with these details already exists.', 409);
    }
    console.error('[admin] create admin failed:', err.message);
    return sendError(res, 'An error occurred while creating the administrator.', 500);
  }
});

// ============================================================
// Platform settings (key/value)
//   GET /api/admin/settings
//   PUT /api/admin/settings  { settings: { key: value, ... } }
// ============================================================
router.get('/settings', async (req, res) => {
  try {
    const rows = await prisma.platform_settings.findMany({ orderBy: { key: 'asc' } });
    const settings = {};
    for (const r of rows) settings[r.key] = r.value;
    return sendSuccess(res, { settings }, 'Settings retrieved successfully');
  } catch (err) {
    console.error('[admin] get settings failed:', err.message);
    return sendError(res, 'An error occurred while retrieving settings.', 500);
  }
});

router.put('/settings', async (req, res) => {
  const input = getInput(req);
  const settings = input.settings && typeof input.settings === 'object' ? input.settings : input;
  const entries = Object.entries(settings).filter(
    ([k]) => typeof k === 'string' && k.trim().length > 0
  );
  if (entries.length === 0) {
    return sendError(res, 'No settings provided.', 422);
  }
  try {
    await prisma.$transaction(
      entries.map(([key, value]) =>
        prisma.platform_settings.upsert({
          where: { key },
          update: { value: String(value), updated_by: Number(req.admin.user_id), updated_at: new Date() },
          create: { key, value: String(value), updated_by: Number(req.admin.user_id) },
        })
      )
    );
    await writeAudit(
      req.admin.user_id,
      'settings.update',
      'platform_settings',
      null,
      { keys: entries.map(([k]) => k) },
      getClientIp(req)
    );
    return sendSuccess(res, { updated: entries.length }, 'Settings updated successfully');
  } catch (err) {
    console.error('[admin] update settings failed:', err.message);
    return sendError(res, 'An error occurred while updating settings.', 500);
  }
});

// ============================================================
// Suspend / activate a user
//   PATCH /api/admin/users/:id/status  { is_active: 0|1 }
// ============================================================
router.patch('/users/:id/status', async (req, res) => {
  const userId = parseInt(req.params.id, 10);
  if (userId <= 0) return sendError(res, 'A valid user ID is required.', 400);
  const input = getInput(req);
  const isActive = input.is_active === 0 || input.is_active === '0' || input.status === 'suspended' ? 0 : 1;

  try {
    const target = await prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, role: true, is_active: true },
    });
    if (!target) return sendError(res, 'User not found.', 404);

    // Prevent an admin from suspending themselves (avoids lockout).
    if (Number(target.id) === Number(req.admin.user_id) && isActive === 0) {
      return sendError(res, 'You cannot suspend your own administrator account.', 403);
    }

    await prisma.users.update({ where: { id: userId }, data: { is_active: isActive } });

    // Revoke all of the target's tokens when suspending so the mobile
    // app immediately loses access on its next request.
    if (isActive === 0) {
      await prisma.auth_tokens.updateMany({
        where: { user_id: userId },
        data: { is_revoked: 1 },
      });
    }

    await writeAudit(
      req.admin.user_id,
      isActive === 0 ? 'user.suspend' : 'user.activate',
      'users',
      userId,
      { previous: target.is_active, next: isActive },
      getClientIp(req)
    );

    return sendSuccess(
      res,
      { id: userId, is_active: Boolean(isActive) },
      isActive === 0 ? 'User suspended successfully' : 'User activated successfully'
    );
  } catch (err) {
    console.error('[admin] update user status failed:', err.message);
    return sendError(res, 'An error occurred while updating the user status.', 500);
  }
});

module.exports = router;
