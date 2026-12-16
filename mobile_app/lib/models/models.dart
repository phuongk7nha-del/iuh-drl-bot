enum EventFilter { all, openFree, openAll, closed }

class SlotInfo {
  final int registered;
  final int total;
  final int remaining;

  const SlotInfo({
    required this.registered,
    required this.total,
    required this.remaining,
  });

  factory SlotInfo.fromJson(Map<String, dynamic> json) => SlotInfo(
        registered: (json['registered'] as num?)?.toInt() ?? 0,
        total: (json['total'] as num?)?.toInt() ?? 0,
        remaining: (json['remaining'] as num?)?.toInt() ?? 0,
      );
}

class ConflictInfo {
  final bool isConflict;
  final String? subject;
  final String label;

  const ConflictInfo({
    required this.isConflict,
    this.subject,
    required this.label,
  });

  factory ConflictInfo.fromJson(Map<String, dynamic> json) => ConflictInfo(
        isConflict: json['isConflict'] == true,
        subject: json['subject'] as String?,
        label: (json['label'] as String?) ?? '❓ Không rõ lịch',
      );
}

class DrlEvent {
  final String id;
  final String title;
  final String points;
  final String rawStatus;
  final bool isAvailable;
  final SlotInfo? slots;
  final int? vnDay;
  final String registerHref;
  final String timeText;
  final String startIso;
  final String endIso;
  final String location;
  final ConflictInfo conflictInfo;

  const DrlEvent({
    required this.id,
    required this.title,
    required this.points,
    required this.rawStatus,
    required this.isAvailable,
    this.slots,
    this.vnDay,
    this.registerHref = '',
    required this.timeText,
    this.startIso = '',
    this.endIso = '',
    required this.location,
    required this.conflictInfo,
  });

  factory DrlEvent.fromJson(Map<String, dynamic> json) => DrlEvent(
        id: (json['id'] ?? '').toString(),
        title: (json['title'] ?? '').toString(),
        points: (json['points'] ?? '').toString(),
        rawStatus: (json['rawStatus'] ?? '').toString(),
        isAvailable: json['isAvailable'] == true,
        slots: json['slots'] is Map<String, dynamic>
            ? SlotInfo.fromJson(json['slots'] as Map<String, dynamic>)
            : null,
        vnDay: (json['vnDay'] as num?)?.toInt(),
        registerHref: (json['registerHref'] ?? '').toString(),
        timeText: (json['timeText'] ?? '').toString(),
        startIso: (json['startIso'] ?? '').toString(),
        endIso: (json['endIso'] ?? '').toString(),
        location: (json['location'] ?? '').toString(),
        conflictInfo: json['conflictInfo'] is Map<String, dynamic>
            ? ConflictInfo.fromJson(json['conflictInfo'] as Map<String, dynamic>)
            : const ConflictInfo(isConflict: false, label: '❓ Không rõ lịch'),
      );
}

class ScheduleClass {
  final int day;
  final String subject;
  final String room;
  final String lecturer;
  final String start;
  final String end;
  final String startDate;
  final String endDate;
  final String type;

  const ScheduleClass({
    required this.day,
    required this.subject,
    required this.room,
    required this.lecturer,
    required this.start,
    required this.end,
    required this.startDate,
    required this.endDate,
    this.type = 'theory',
  });

  factory ScheduleClass.fromJson(Map<String, dynamic> json) => ScheduleClass(
        day: (json['day'] as num?)?.toInt() ?? 2,
        subject: (json['subject'] ?? '').toString(),
        room: (json['room'] ?? '').toString(),
        lecturer: (json['lecturer'] ?? '').toString(),
        start: (json['start'] ?? '').toString(),
        end: (json['end'] ?? '').toString(),
        startDate: (json['start_date'] ?? '').toString(),
        endDate: (json['end_date'] ?? '').toString(),
        type: (json['type'] ?? 'theory').toString(),
      );
}

class WeekSchedule {
  final String weekStart;
  final String weekEnd;
  final String label;
  final bool hasTable;
  final List<ScheduleClass> classes;

  const WeekSchedule({
    required this.weekStart,
    required this.weekEnd,
    required this.label,
    required this.hasTable,
    required this.classes,
  });

  factory WeekSchedule.fromJson(Map<String, dynamic> json) => WeekSchedule(
        weekStart: (json['week_start'] ?? '').toString(),
        weekEnd: (json['week_end'] ?? '').toString(),
        label: (json['label'] ?? '').toString(),
        hasTable: json['has_table'] == true,
        classes: ((json['classes'] as List<dynamic>?) ?? [])
            .whereType<Map<String, dynamic>>()
            .map(ScheduleClass.fromJson)
            .toList(),
      );
}

class BotSnapshot {
  final DateTime? updatedAt;
  final String targetUrl;
  final String scheduleSource;
  final String? scheduleWarning;
  final bool sessionOk;
  final List<DrlEvent> events;
  final List<ScheduleClass> weeklyClasses;
  final List<WeekSchedule> schedulesByWeek;
  final int bufferMinutes;

  const BotSnapshot({
    this.updatedAt,
    required this.targetUrl,
    required this.scheduleSource,
    this.scheduleWarning,
    required this.sessionOk,
    required this.events,
    required this.weeklyClasses,
    this.schedulesByWeek = const [],
    required this.bufferMinutes,
  });

  factory BotSnapshot.fromJson(Map<String, dynamic> json) {
    final rawEvents = (json['events'] as List<dynamic>? ?? []);
    final rawClasses = (json['weekly_classes'] as List<dynamic>? ?? []);
    final rawWeeks = (json['schedules_by_week'] as List<dynamic>? ?? []);
    return BotSnapshot(
      updatedAt: DateTime.tryParse((json['updated_at'] ?? '').toString()),
      targetUrl: (json['target_url'] ?? 'https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu').toString(),
      scheduleSource: (json['schedule_source'] ?? 'unknown').toString(),
      scheduleWarning: json['schedule_warning'] as String?,
      sessionOk: json['session_ok'] == true,
      events: rawEvents.whereType<Map<String, dynamic>>().map(DrlEvent.fromJson).toList(),
      weeklyClasses: rawClasses.whereType<Map<String, dynamic>>().map(ScheduleClass.fromJson).toList(),
      schedulesByWeek: rawWeeks.whereType<Map<String, dynamic>>().map(WeekSchedule.fromJson).toList(),
      bufferMinutes: (json['buffer_minutes'] as num?)?.toInt() ?? 30,
    );
  }
}

class UserConfig {
  final bool autoRegisterEnabled;
  final List<int> autoRegisterDays;
  final int bufferMinutes;

  const UserConfig({
    this.autoRegisterEnabled = false,
    this.autoRegisterDays = const [],
    this.bufferMinutes = 30,
  });

  UserConfig copyWith({
    bool? autoRegisterEnabled,
    List<int>? autoRegisterDays,
    int? bufferMinutes,
  }) =>
      UserConfig(
        autoRegisterEnabled: autoRegisterEnabled ?? this.autoRegisterEnabled,
        autoRegisterDays: autoRegisterDays ?? this.autoRegisterDays,
        bufferMinutes: bufferMinutes ?? this.bufferMinutes,
      );

  factory UserConfig.fromJson(Map<String, dynamic> json) => UserConfig(
        autoRegisterEnabled: json['auto_register_enabled'] == true,
        autoRegisterDays: ((json['auto_register_days'] as List<dynamic>?) ?? [])
            .map((e) => (e as num).toInt())
            .toList(),
        bufferMinutes: (json['buffer_minutes'] as num?)?.toInt() ?? 30,
      );
}
