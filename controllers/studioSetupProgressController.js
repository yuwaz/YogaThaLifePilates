const {
  sequelize, Studio, Salon, Equipment, MemberType, PaymentMethod, LessonPackage, User,
} = require('../models');
const { getAuthenticatedStudioId } = require('../middleware/tenantContext');
const { TEACHING_ROLES } = require('../services/attendanceInstructorService');

exports.getStudioSetupProgress = async (req, res) => {
  try {
    const studioId = getAuthenticatedStudioId(req);
    const progress = await sequelize.transaction(async (transaction) => {
      const studio = await Studio.findOne({
        where: { id: studioId },
        attributes: ['id', 'onboardingCompleted'],
        transaction,
      });
      if (!studio) return null;

      const [salons, equipment, memberTypes, paymentMethods, lessonPackages, teachingUsers, usableEquipment] = await Promise.all([
        Salon.count({ where: { studioId }, transaction }),
        Equipment.count({ where: { studioId }, transaction }),
        MemberType.count({ where: { studioId }, transaction }),
        PaymentMethod.count({ where: { studioId }, transaction }),
        LessonPackage.count({ where: { studioId }, transaction }),
        User.count({ where: { studioId, role: TEACHING_ROLES }, transaction }),
        Equipment.count({
          where: { studioId, type: ['Mat', 'Reformer'] },
          include: [{ model: Salon, required: true, where: { studioId } }],
          transaction,
        }),
      ]);

      const requirements = {
        salons: salons > 0,
        equipment: equipment > 0,
        memberTypes: memberTypes > 0,
        paymentMethods: paymentMethods > 0,
        lessonPackages: lessonPackages > 0,
        teachingUsers: teachingUsers > 0,
      };
      const completedCount = Object.values(requirements).filter(Boolean).length;
      const totalCount = Object.keys(requirements).length;
      return {
        studioId,
        requirements,
        completedCount,
        totalCount,
        progressPercent: Math.round(completedCount * 100 / totalCount),
        reservationSetupReady: usableEquipment > 0,
        setupCompleted: completedCount === totalCount,
        legacyOnboardingCompleted: Boolean(studio.onboardingCompleted),
      };
    });

    if (!progress) return res.status(404).json({ error: 'Not found' });
    return res.json(progress);
  } catch (err) {
    console.error('Studio setup progress error:', err);
    return res.status(err.status || 500).json({ error: 'Server error' });
  }
};
