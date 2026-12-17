const { Op } = require('sequelize');
const { Member, MemberType, Reservation, Payment, LessonPackage, Salon, Equipment, Attendance, Expense, User, ManualCardUsage, Studio } = require('../models');
const { withStudioWhere, getAuthenticatedStudioId } = require('../middleware/tenantContext');
const { buildFeeResolver } = require('../services/instructorFeeHistoryService');

function calendarDateUtc(value) {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new Error('Invalid report date');
  }
  return timestamp;
}

function startOfLocalDate(value, formatter) {
  const utcMidnight = calendarDateUtc(value);
  const localParts = (time) => {
    const parts = formatter.formatToParts(new Date(time));
    const get = (type) => Number(parts.find((part) => part.type === type).value);
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
  };
  const localDay = (parts) => parts.year * 10000 + parts.month * 100 + parts.day;
  const targetDay = Number(value.replace(/-/g, ''));
  const offsets = new Set();
  for (let hours = -48; hours <= 48; hours += 6) {
    const instant = utcMidnight + hours * 3600000;
    const parts = localParts(instant);
    const localAsUtc = new Date(0);
    localAsUtc.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    localAsUtc.setUTCHours(parts.hour, parts.minute, parts.second, 0);
    offsets.add(localAsUtc.getTime() - instant);
  }
  const midnights = [...offsets].map((offset) => utcMidnight - offset).filter((instant) => {
    const parts = localParts(instant);
    return localDay(parts) === targetDay && parts.hour === 0 && parts.minute === 0 && parts.second === 0;
  });
  if (midnights.length) return new Date(Math.min(...midnights));

  // Some zones skip midnight (or an entire date); find the first existing instant.
  let previous = utcMidnight - 48 * 3600000;
  for (let instant = previous + 3600000; instant <= utcMidnight + 48 * 3600000; instant += 3600000) {
    if (localDay(localParts(instant)) >= targetDay) {
      let low = previous;
      let high = instant;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (localDay(localParts(middle)) >= targetDay) high = middle;
        else low = middle;
      }
      return new Date(high);
    }
    previous = instant;
  }
  throw new Error('Unable to resolve report date in studio timezone');
}

exports.getReports = async (req, res) => {
  try {
    const { mode = 'daily', startDate, endDate, salonId } = req.query;
    const studioId = getAuthenticatedStudioId(req);
    const dateFilter = {};
    if (startDate) dateFilter[Op.gte] = startDate;
    if (endDate) dateFilter[Op.lte] = endDate;
    const timestampFilter = {};
    if (startDate || endDate) {
      const studio = await Studio.findByPk(studioId, { attributes: ['timezone'] });
      if (!studio) return res.status(404).json({ error: 'Not found' });
      const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: studio.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      });
      const isCalendarDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
      if (startDate) timestampFilter[Op.gte] = isCalendarDate(startDate) ? startOfLocalDate(startDate, formatter) : startDate;
      if (endDate) {
        if (isCalendarDate(endDate)) {
          const nextDate = new Date(calendarDateUtc(endDate) + 86400000);
          timestampFilter[Op.lt] = startOfLocalDate(nextDate.toISOString().slice(0, 10), formatter);
        } else {
          timestampFilter[Op.lte] = endDate;
        }
      }
    }
    // Salon filter (SQLite-safe)
    let salonIds = [];
    let members = [];
    if (salonId !== undefined && salonId !== null) {
      const salonIdNum = Number(salonId);
      if (isNaN(salonIdNum)) {
        return res.status(400).json({ error: 'Geçersiz salon filtresi.' });
      }
      const salon = await Salon.findOne({ where: withStudioWhere(req, { id: salonIdNum }) });
      if (!salon) {
        return res.status(404).json({ error: 'Not found' });
      }
      salonIds = [salonIdNum];
      // Fetch all members (active + inactive), then filter in JS for historical reporting
      members = await Member.findAll({ where: withStudioWhere(req, {}) });
      members = members.filter(m => Array.isArray(m.assignedSalonIds) && m.assignedSalonIds.includes(salonIdNum));
    } else {
      // No salon filter, use all members for historical reporting
      members = await Member.findAll({ where: withStudioWhere(req, {}) });
      const salons = await Salon.findAll({ where: withStudioWhere(req, {}), attributes: ['id'] });
      salonIds = salons.map(s => s.id);
    }
    const activeMemberCount = members.filter(m => m.isActive === true).length;
    const inactiveMemberCount = members.length - activeMemberCount;
    console.log('[Reports] members included count:', members.length);
    console.log('[Reports] active/inactive included for historical report:', {
      active: activeMemberCount,
      inactive: inactiveMemberCount
    });
    const memberIds = members.map(m => m.id);
    // MemberType breakdown
    const memberTypes = await MemberType.findAll({ where: withStudioWhere(req, {}) });
    const memberTypeMap = {};
    memberTypes.forEach(mt => { memberTypeMap[mt.id] = mt; });
    const memberTypeBreakdown = memberTypes.map(mt => ({
      memberTypeId: mt.id,
      memberTypeName: mt.name,
      memberTypeColor: mt.color,
      memberCount: members.filter(m => m.memberTypeId === mt.id).length
    }));
    // Payments
    const payments = await Payment.findAll({
      where: {
        studioId,
        memberId: { [Op.in]: memberIds },
        date: dateFilter
      }
    });
    const receivedPayments = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const pendingPayments = members.reduce((sum, m) => sum + Number(m.totalDebt || 0), 0);
    const totalDebt = members.reduce((sum, m) => sum + Number(m.totalDebt || 0), 0);
    // Member credit (negative balances) reported separately so prepaid credit
    // is visible instead of only netting down totalDebt.
    const prepaidCredit = members.reduce((sum, m) => sum + Math.min(0, Number(m.totalDebt || 0)), 0);
    // --- Sold Package Revenue Calculation ---
    const { MemberLessonPackage } = require('../models');
    let soldPackageRevenue = 0;
    let soldPackageCount = 0, soldLessonCount = 0, soldLessonHours = 0, packageBreakdown = [];
    // Build filter for MemberLessonPackage
    let packageWhere = {};
    packageWhere.memberId = { [Op.in]: memberIds };
    if (startDate || endDate) packageWhere.assignedAt = timestampFilter;
    packageWhere.studioId = studioId;
    const assignments = await MemberLessonPackage.findAll({ where: packageWhere });
    // Fetch all lesson packages for fallback price
    const lessonPackages = await LessonPackage.findAll({ where: withStudioWhere(req, {}) });
    const lessonPackageMap = {};
    lessonPackages.forEach(lp => { lessonPackageMap[lp.id] = lp; });
    // For breakdown
    const packageIdToAssignments = {};
    assignments.forEach(a => {
      if (!packageIdToAssignments[a.lessonPackageId]) packageIdToAssignments[a.lessonPackageId] = [];
      packageIdToAssignments[a.lessonPackageId].push(a);
    });
    // Calculate soldPackageRevenue and breakdown
    for (const lp of lessonPackages) {
      const assigned = packageIdToAssignments[lp.id] || [];
      let packageRevenue = 0;
      let lessonCount = 0;
      assigned.forEach(a => {
        let price = a.finalPrice != null ? a.finalPrice : (a.originalPrice != null ? a.originalPrice : Number(lp.price || 0));
        packageRevenue += Number(price);
        // lessonCount fallback: use lp.lessonCount if available
        lessonCount += lp.lessonCount || 0;
      });
      soldPackageRevenue += packageRevenue;
      soldPackageCount += assigned.length;
      soldLessonCount += lessonCount;
      soldLessonHours += lessonCount; // 1 hour per lesson
      packageBreakdown.push({
        lessonPackageId: lp.id,
        lessonPackageName: lp.name,
        packageCount: assigned.length,
        lessonCount,
        lessonHours: lessonCount,
        revenue: packageRevenue
      });
    }
    // [Reports] soldPackageRevenue debug log
    console.log('[Reports] soldPackageRevenue:', soldPackageRevenue);
    // Card-based attendance revenue summary (safe, will not break reports)
    let totalCardBasedAttendanceCount = 0;
    let totalCardBasedRevenue = 0;
    let totalAutomaticUsageCount = 0;
    let totalManualUsageCount = 0;
    let totalAutomaticRevenue = 0;
    let totalManualRevenue = 0;
    let cardBasedSummary = [];
    // --- New: Attendance metrics ---
    let totalAttendanceCount = 0;
    let instructorAttendanceBreakdown = [];
    try {
      const cardBasedMemberTypes = memberTypes.filter(mt => mt.isCardBased === true);
      const cardBasedMemberTypeIds = cardBasedMemberTypes.map(mt => mt.id);
      let attendanceWhere = { date: timestampFilter, studioId, kind: 'completed', memberId: { [Op.in]: memberIds } };
      const attendances = await Attendance.findAll({ where: attendanceWhere });
      totalAttendanceCount = attendances.length;
      // Instructor breakdown by the instructor who actually taught (attendance.instructorId).
      // member.assignedInstructorId is intentionally NOT used here.
      const instructorMap = {};
      for (const a of attendances) {
        const instructorId = a.instructorId != null ? Number(a.instructorId) : null;
        if (instructorId && !Number.isNaN(instructorId)) {
          if (!instructorMap[instructorId]) {
            instructorMap[instructorId] = { instructorId, instructorName: null, attendanceCount: 0 };
          }
          instructorMap[instructorId].attendanceCount++;
        }
      }
      // Fill instructor names
      for (const key in instructorMap) {
        const instructor = await User.findOne({ where: withStudioWhere(req, { id: instructorMap[key].instructorId }), attributes: ['id', 'username'] });
        instructorMap[key].instructorName = instructor ? instructor.username : '';
      }
      instructorAttendanceBreakdown = Object.values(instructorMap);
      // Card-based automatic summary from attendances
      const memberIdToType = {};
      members.forEach(m => { memberIdToType[m.id] = m.memberTypeId; });
      const cardBasedAttendances = attendances.filter(a => cardBasedMemberTypeIds.includes(memberIdToType[a.memberId]));
      const automaticCardBasedSummaryMap = {};
      cardBasedAttendances.forEach(a => {
        const mtId = memberIdToType[a.memberId];
        if (!automaticCardBasedSummaryMap[mtId]) {
          automaticCardBasedSummaryMap[mtId] = { usageCount: 0 };
        }
        automaticCardBasedSummaryMap[mtId].usageCount++;
      });

      // Manual card usage summary from ManualCardUsages (isolated from attendances)
      const manualWhere = {};
      manualWhere.studioId = studioId;
      if (startDate || endDate) manualWhere.usageDate = dateFilter;
      if (cardBasedMemberTypeIds.length) {
        manualWhere.memberTypeId = { [Op.in]: cardBasedMemberTypeIds };
      } else {
        manualWhere.memberTypeId = -1;
      }

      const manualCardUsages = await ManualCardUsage.findAll({ where: manualWhere });
      const manualCardBasedSummaryMap = {};
      manualCardUsages.forEach((row) => {
        const mtId = Number(row.memberTypeId);
        if (!manualCardBasedSummaryMap[mtId]) {
          manualCardBasedSummaryMap[mtId] = { usageCount: 0 };
        }
        manualCardBasedSummaryMap[mtId].usageCount += Number(row.usageCount || 0);
      });

      cardBasedSummary = cardBasedMemberTypes.map(mt => {
        const automaticUsageCount = Number(automaticCardBasedSummaryMap[mt.id]?.usageCount || 0);
        const manualUsageCount = Number(manualCardBasedSummaryMap[mt.id]?.usageCount || 0);
        const attendanceCount = automaticUsageCount + manualUsageCount;
        const cardUsageFee = Number(mt.cardUsageFee || 0);
        const automaticRevenue = automaticUsageCount * cardUsageFee;
        const manualRevenue = manualUsageCount * cardUsageFee;
        return {
          memberTypeId: mt.id,
          memberTypeName: mt.name,
          attendanceCount,
          automaticUsageCount,
          manualUsageCount,
          cardUsageFee,
          automaticRevenue,
          manualRevenue,
          revenue: automaticRevenue + manualRevenue
        };
      }).filter(row => row.attendanceCount > 0);
      totalCardBasedAttendanceCount = cardBasedSummary.reduce((sum, row) => sum + row.attendanceCount, 0);
      totalCardBasedRevenue = cardBasedSummary.reduce((sum, row) => sum + row.revenue, 0);
      totalAutomaticUsageCount = cardBasedSummary.reduce((sum, row) => sum + Number(row.automaticUsageCount || 0), 0);
      totalManualUsageCount = cardBasedSummary.reduce((sum, row) => sum + Number(row.manualUsageCount || 0), 0);
      totalAutomaticRevenue = cardBasedSummary.reduce((sum, row) => sum + Number(row.automaticRevenue || 0), 0);
      totalManualRevenue = cardBasedSummary.reduce((sum, row) => sum + Number(row.manualRevenue || 0), 0);
      // [Reports] totalCardBasedRevenue debug log
      console.log('[Reports] totalCardBasedRevenue:', totalCardBasedRevenue);
    } catch (err) {
      totalCardBasedAttendanceCount = 0;
      totalCardBasedRevenue = 0;
      totalAutomaticUsageCount = 0;
      totalManualUsageCount = 0;
      totalAutomaticRevenue = 0;
      totalManualRevenue = 0;
      cardBasedSummary = [];
      totalAttendanceCount = 0;
      instructorAttendanceBreakdown = [];
    }
    const cardBasedRevenue = totalCardBasedRevenue;
    const cardBasedRevenueByType = cardBasedSummary.map(row => ({
      memberTypeId: row.memberTypeId,
      name: row.memberTypeName,
      count: row.attendanceCount,
      automaticUsageCount: row.automaticUsageCount,
      manualUsageCount: row.manualUsageCount,
      automaticRevenue: row.automaticRevenue,
      manualRevenue: row.manualRevenue,
      revenue: row.revenue
    }));

    let instructorSessionBreakdown = [];
    try {
      const reservationWhereForSessions = {};
      if (startDate || endDate) reservationWhereForSessions.date = dateFilter;
      if (salonId !== undefined && salonId !== null) reservationWhereForSessions.salonId = Number(salonId);

      const sessionAttendances = await Attendance.findAll({
        where: {
          studioId,
          kind: 'completed',
          reservationId: { [Op.not]: null },
          instructorId: { [Op.not]: null },
        },
        include: [{
          model: Reservation,
          required: true,
          attributes: ['id', 'salonId', 'date', 'time'],
          where: {
            ...reservationWhereForSessions,
            studioId,
          },
        }, {
          model: Member,
          required: false,
          attributes: ['id', 'name', 'memberTypeId'],
          include: [{
            model: MemberType,
            required: false,
            attributes: ['id', 'isCardBased', 'sessionType'],
          }],
        }],
        attributes: ['id', 'instructorId', 'reservationId'],
      });

      const instructorIds = [...new Set(sessionAttendances.map((a) => Number(a.instructorId)).filter((id) => !Number.isNaN(id)))];
      const users = instructorIds.length
        ? await User.findAll({
            where: withStudioWhere(req, { id: { [Op.in]: instructorIds } }),
            attributes: ['id', 'username', 'groupSessionFee', 'individualSessionFee'],
          })
        : [];
      const instructorNameById = new Map(users.map((u) => [Number(u.id), u.username]));
      // Per-session fee resolution: latest UserFeeHistory entry effective on the
      // session's Reservation.date. Sessions predating an instructor's first history
      // entry keep the legacy current-fee behavior (no retroactive repricing).
      const { feeFor, currentFeeById } = await buildFeeResolver({ studioId, instructorIds });

      const salonsForNames = await Salon.findAll({ where: withStudioWhere(req, {}), attributes: ['id', 'name'] });
      const salonNameById = new Map(salonsForNames.map((s) => [Number(s.id), s.name]));

      // Payout dedup: one session per instructor per class slot
      // (studio + salon + reservation date/time + instructorId). Multiple instructors
      // may legitimately teach different members in the same slot and each is paid once.
      const grouped = new Map();
      for (const attendance of sessionAttendances) {
        const reservation = attendance.Reservation;
        const member = attendance.Member;
        if (!reservation) continue;

        const instructorId = Number(attendance.instructorId);
        const salonIdNum = Number(reservation.salonId);
        const aggregateKey = `${instructorId}|${salonIdNum}`;
        const sessionKey = `${reservation.date}|${reservation.time}`;

        if (!grouped.has(aggregateKey)) {
          grouped.set(aggregateKey, {
            instructorId,
            instructorName: instructorNameById.get(instructorId) || 'Bilinmeyen Eğitmen',
            salonId: salonIdNum,
            salonName: salonNameById.get(salonIdNum) || `Salon ID ${salonIdNum}`,
            participantCount: 0,
            sessions: new Map(),
          });
        }

        const row = grouped.get(aggregateKey);
        row.participantCount += 1;

        if (!row.sessions.has(sessionKey)) {
          row.sessions.set(sessionKey, {
            date: reservation.date,
            time: reservation.time,
            salonId: salonIdNum,
            salonName: row.salonName,
            participantCount: 0,
            members: [],
            memberIds: new Set(),
            hasGroupSignal: false,
            hasIndividualSignal: false,
          });
        }

        const session = row.sessions.get(sessionKey);
        const memberId = member ? Number(member.id) : null;
        const memberName = member && member.name ? member.name : '-';
        const memberType = member && member.MemberType ? member.MemberType : null;
        const isCardBased = memberType ? memberType.isCardBased === true : false;
        const rawSessionType = memberType && typeof memberType.sessionType === 'string'
          ? memberType.sessionType.trim().toLowerCase()
          : null;

        const isGroupParticipant =
          !memberType ||
          isCardBased ||
          rawSessionType === 'group' ||
          (rawSessionType !== 'individual' && rawSessionType !== 'group');

        if (isGroupParticipant) {
          session.hasGroupSignal = true;
        } else if (rawSessionType === 'individual') {
          session.hasIndividualSignal = true;
        }

        if (memberId === null || Number.isNaN(memberId)) {
          session.members.push({
            memberId: null,
            memberName,
          });
        } else if (!session.memberIds.has(String(memberId))) {
          session.memberIds.add(String(memberId));
          session.members.push({
            memberId,
            memberName,
          });
        }
      }

      instructorSessionBreakdown = Array.from(grouped.values())
        .map((row) => {
          const sessionValues = Array.from(row.sessions.values());
          const groupSessionCount = sessionValues.filter((session) => session.hasGroupSignal).length;
          const individualSessionCount = sessionValues.length - groupSessionCount;
          // Fee applied per session date (point-in-time), never per attendee.
          let totalInstructorPayout = 0;
          for (const session of sessionValues) {
            const sessionFee = feeFor(row.instructorId, session.date);
            totalInstructorPayout += session.hasGroupSignal
              ? Number(sessionFee.groupSessionFee || 0)
              : Number(sessionFee.individualSessionFee || 0);
          }
          // Response fee fields keep their existing shape and show the current rates.
          const feeConfig = currentFeeById.get(row.instructorId) || { groupSessionFee: 0, individualSessionFee: 0 };
          const groupSessionFee = Number(feeConfig.groupSessionFee || 0);
          const individualSessionFee = Number(feeConfig.individualSessionFee || 0);

          return {
            instructorId: row.instructorId,
            instructorName: row.instructorName,
            salonId: row.salonId,
            salonName: row.salonName,
            sessionCount: row.sessions.size,
            participantCount: row.participantCount,
            sessions: sessionValues
              .map((session) => ({
                date: session.date,
                time: session.time,
                salonId: session.salonId,
                salonName: session.salonName,
                participantCount: session.members.length,
                members: session.members,
              }))
              .sort((a, b) => {
                if (a.date === b.date) {
                  return String(a.time).localeCompare(String(b.time), 'tr');
                }
                return String(a.date).localeCompare(String(b.date), 'tr');
              }),
            groupSessionCount,
            individualSessionCount,
            groupSessionFee,
            individualSessionFee,
            totalInstructorPayout,
          };
        })
        .sort((a, b) => {
          if (a.instructorName === b.instructorName) {
            return a.salonName.localeCompare(b.salonName, 'tr');
          }
          return a.instructorName.localeCompare(b.instructorName, 'tr');
        });
    } catch (err) {
      instructorSessionBreakdown = [];
    }

    console.log('[Reports] cardBasedRevenue:', cardBasedRevenue);
    console.log('[Reports] cardBasedRevenueByType:', cardBasedRevenueByType);
    // Occupancy
    const reservationWhere = {
      studioId,
      date: dateFilter,
      salonId: { [Op.in]: salonIds }
    };
    const reservations = await Reservation.findAll({ where: reservationWhere });
    const occupiedSlots = reservations.length;
    // Equipment count for salons
    const equipments = await Equipment.findAll({ where: { studioId, salonId: { [Op.in]: salonIds } } });
    const equipmentCount = equipments.length;
    // Slot calculation
    const slotCountPerDay = equipmentCount * 15; // 07:00-21:00
    // Date range calculation
    const start = new Date(startDate);
    const end = new Date(endDate);
    const dayCount = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
    const totalSlots = slotCountPerDay * dayCount;
    const occupancyRate = totalSlots > 0 ? (occupiedSlots / totalSlots) * 100 : 0;
    // Occupancy breakdown
    let occupancyBreakdown = [];
    if (mode === 'daily') {
      for (let hour = 7; hour < 22; hour++) {
        const label = hour.toString().padStart(2, '0') + ':00';
        const occ = reservations.filter(r => Number(r.time.split(':')[0]) === hour).length;
        occupancyBreakdown.push({
          label,
          occupiedSlots: occ,
          totalSlots: equipmentCount,
          occupancyRate: equipmentCount > 0 ? (occ / equipmentCount) * 100 : 0
        });
      }
    } else {
      for (let d = 0; d < dayCount; d++) {
        const date = new Date(start);
        date.setDate(start.getDate() + d);
        const dateStr = date.toISOString().slice(0, 10);
        const occ = reservations.filter(r => r.date === dateStr).length;
        occupancyBreakdown.push({
          label: dateStr,
          occupiedSlots: occ,
          totalSlots: slotCountPerDay,
          occupancyRate: slotCountPerDay > 0 ? (occ / slotCountPerDay) * 100 : 0
        });
      }
    }
    // --- New: Discount metrics ---
    // Use same assignments as above for discount calculation
    let totalDiscountAmount = 0;
    for (const a of assignments) {
      const discount = (a.originalPrice || 0) - (a.finalPrice || 0);
      if (discount > 0) totalDiscountAmount += discount;
    }
    // Expenses total in selected range/salon
    const expenseWhere = {};
    expenseWhere.studioId = studioId;
    if (startDate || endDate) expenseWhere.date = dateFilter;
    if (salonId !== undefined && salonId !== null) expenseWhere.salonId = Number(salonId);
    const expenses = await Expense.findAll({ where: expenseWhere });
    const totalExpenses = expenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);
    // Response
    // --- Total Revenue/Income/Profit Calculation ---
    const totalRevenue = soldPackageRevenue + totalCardBasedRevenue;
    const totalIncome = soldPackageRevenue + cardBasedRevenue;
    const netProfit = totalIncome - totalExpenses;
    // Estimated Instructor Cost: sum of the already-computed instructorSessionBreakdown payouts (no new queries).
    const estimatedInstructorCost = instructorSessionBreakdown.reduce(
      (sum, row) => sum + Number(row.totalInstructorPayout || 0),
      0
    );
    const estimatedNetProfit = totalIncome - totalExpenses - estimatedInstructorCost;
    // [Reports] totalRevenue debug log
    console.log('[Reports] totalRevenue:', totalRevenue);
    console.log('[Reports] totalIncome:', totalIncome);
    console.log('[Reports] totalExpenses:', totalExpenses);
    console.log('[Reports] netProfit:', netProfit);
    res.json({
      summary: {
        memberCount: members.length,
        receivedPayments,
        pendingPayments,
        totalDebt,
        prepaidCredit,
        soldPackageCount,
        soldLessonCount,
        soldLessonHours,
        occupiedSlots,
        totalSlots,
        occupancyRate,
        totalCardBasedAttendanceCount,
        totalCardBasedRevenue,
        cardBasedRevenue,
        automaticUsageCount: totalAutomaticUsageCount,
        manualUsageCount: totalManualUsageCount,
        automaticRevenue: totalAutomaticRevenue,
        manualRevenue: totalManualRevenue,
        totalAttendanceCount,
        totalDiscountAmount,
        soldPackageRevenue, // Satılan Paket Tutarı
        totalRevenue, // Toplam Ciro
        totalIncome,
        totalExpenses,
        netProfit,
        estimatedInstructorCost,
        estimatedNetProfit
      },
      memberTypeBreakdown,
      packageBreakdown,
      paymentBreakdown: {
        received: receivedPayments,
        pending: pendingPayments,
        totalDebt,
        prepaidCredit
      },
      occupancyBreakdown,
      cardBasedSummary,
      cardBasedRevenueByType,
      instructorAttendanceBreakdown,
      instructorSessionBreakdown
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};
