import '../models/models.dart';

BotSnapshot buildMockSnapshot() {
  final now = DateTime.now();
  final today = DateTime(now.year, now.month, now.day);
  final thisMon = today.subtract(Duration(days: today.weekday - 1));
  String fmtIso(DateTime d) =>
      '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  String fmtShort(DateTime d) =>
      '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}';

  WeekSchedule makeWeek(int offset, List<ScheduleClass> items) {
    final mon = thisMon.add(Duration(days: offset * 7));
    final sun = mon.add(const Duration(days: 6));
    return WeekSchedule(
      weekStart: fmtIso(mon),
      weekEnd: fmtIso(sun),
      label: '${fmtShort(mon)} - ${fmtShort(sun)}',
      hasTable: true,
      classes: items,
    );
  }

  final thisWeekClasses = [
    ScheduleClass(
      day: 2,
      subject: 'Khí cụ điện (LT)',
      room: 'X11.02',
      lecturer: 'TS Bạch Thanh Quý',
      start: '08:10',
      end: '09:50',
      startDate: fmtIso(thisMon),
      endDate: fmtIso(thisMon),
    ),
    ScheduleClass(
      day: 4,
      subject: 'Máy điện (LT)',
      room: 'X11.02',
      lecturer: 'ThS Phạm Hoàng Đạt',
      start: '12:30',
      end: '15:00',
      startDate: fmtIso(thisMon.add(const Duration(days: 2))),
      endDate: fmtIso(thisMon.add(const Duration(days: 2))),
      type: 'makeup',
    ),
    ScheduleClass(
      day: 6,
      subject: 'Ngôn ngữ C (LT)',
      room: 'X11.02',
      lecturer: 'TS Nguyễn Chí Cường',
      start: '08:10',
      end: '09:50',
      startDate: fmtIso(thisMon.add(const Duration(days: 4))),
      endDate: fmtIso(thisMon.add(const Duration(days: 4))),
    ),
  ];

  return BotSnapshot(
    updatedAt: now.subtract(const Duration(minutes: 6)),
    targetUrl: 'https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu',
    scheduleSource: 'dynamic_ok',
    scheduleWarning: null,
    sessionOk: true,
    bufferMinutes: 30,
    events: const [
      DrlEvent(
        id: '4351',
        title: 'Hội thảo Kỹ năng Ứng dụng AI trong Học tập & Nghiên cứu',
        points: '3',
        rawStatus: 'Đăng ký',
        isAvailable: true,
        slots: SlotInfo(registered: 112, total: 200, remaining: 88),
        vnDay: 6,
        timeText: '14:00 - 16:30 ngày 18/12/2026',
        startIso: '2026-12-18T14:00:00+07:00',
        endIso: '2026-12-18T16:30:00+07:00',
        location: 'Hội trường E4',
        conflictInfo: ConflictInfo(isConflict: false, label: '✅ Trống lịch'),
      ),
      DrlEvent(
        id: '4350',
        title: 'Ngày hội Hiến máu Nhân đạo IUH Đợt 2',
        points: '5',
        rawStatus: 'Đăng ký',
        isAvailable: true,
        slots: SlotInfo(registered: 185, total: 200, remaining: 15),
        vnDay: 8,
        timeText: '07:30 - 11:00 ngày 20/12/2026',
        startIso: '2026-12-20T07:30:00+07:00',
        endIso: '2026-12-20T11:00:00+07:00',
        location: 'Sảnh nhà A',
        conflictInfo: ConflictInfo(isConflict: false, label: '✅ Trống lịch'),
      ),
      DrlEvent(
        id: '4349',
        title: 'Tọa đàm Khởi nghiệp Đổi mới Sáng tạo 2026',
        points: '2',
        rawStatus: 'Đăng ký',
        isAvailable: true,
        slots: SlotInfo(registered: 94, total: 150, remaining: 56),
        vnDay: 6,
        timeText: '08:00 - 10:30 ngày 18/12/2026',
        startIso: '2026-12-18T08:00:00+07:00',
        endIso: '2026-12-18T10:30:00+07:00',
        location: 'Hội trường V3',
        conflictInfo: ConflictInfo(
          isConflict: true,
          subject: 'Ngôn ngữ C (LT)',
          label: '⚠️ Trùng môn Ngôn ngữ C (LT)',
        ),
      ),
      DrlEvent(
        id: '4343',
        title: 'Tuyên truyền Phòng chống Tệ nạn Ma túy học đường',
        points: '2',
        rawStatus: 'Đã đủ số lượng',
        isAvailable: false,
        slots: SlotInfo(registered: 250, total: 250, remaining: 0),
        vnDay: 6,
        timeText: '08:00 - 11:30 ngày 04/12/2026',
        startIso: '2026-12-04T08:00:00+07:00',
        endIso: '2026-12-04T11:30:00+07:00',
        location: 'Hội trường E4',
        conflictInfo: ConflictInfo(isConflict: false, label: '✅ Trống lịch'),
      ),
    ],
    weeklyClasses: thisWeekClasses,
    schedulesByWeek: [
      makeWeek(-1, [thisWeekClasses.first]),
      makeWeek(0, thisWeekClasses),
      makeWeek(1, [
        ScheduleClass(
          day: 3,
          subject: '[Lịch thi] Xử lý tín hiệu số',
          room: 'H4.01',
          lecturer: 'ThS Huỳnh Tuyết Vy',
          start: '12:30',
          end: '14:30',
          startDate: fmtIso(thisMon.add(const Duration(days: 8))),
          endDate: fmtIso(thisMon.add(const Duration(days: 8))),
          type: 'exam',
        ),
      ]),
    ],
  );
}
