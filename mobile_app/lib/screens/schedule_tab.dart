// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../models/models.dart';

class ScheduleTab extends StatefulWidget {
  final BotSnapshot snapshot;
  final Future<void> Function() onRefresh;

  const ScheduleTab({super.key, required this.snapshot, required this.onRefresh});

  @override
  State<ScheduleTab> createState() => _ScheduleTabState();
}

class _ScheduleTabState extends State<ScheduleTab> {
  int _weekOffset = 0;

  DateTime get _todayDate {
    final now = DateTime.now();
    return DateTime(now.year, now.month, now.day);
  }

  DateTime get _selectedMonday {
    final t = _todayDate;
    final thisMon = t.subtract(Duration(days: t.weekday - 1));
    return thisMon.add(Duration(days: _weekOffset * 7));
  }

  String _fmtIso(DateTime d) =>
      '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

  String _fmtShort(DateTime d) =>
      '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}';

  String _dayLabel(int day) => day == 8 ? 'Chủ nhật' : 'Thứ $day';

  String _weekTitle(DateTime mon, DateTime sun) {
    final range = '${_fmtShort(mon)} - ${_fmtShort(sun)}';
    if (_weekOffset == 0) return 'Tuần này ($range)';
    if (_weekOffset == -1) return 'Tuần trước ($range)';
    if (_weekOffset == 1) return 'Tuần sau ($range)';
    return 'Tuần $range';
  }

  ({bool hasData, List<ScheduleClass> classes}) _resolveWeek(DateTime mon, DateTime sun) {
    final snap = widget.snapshot;
    final monIso = _fmtIso(mon);
    final sunIso = _fmtIso(sun);

    for (final w in snap.schedulesByWeek) {
      if (w.weekStart == monIso) {
        return (hasData: w.hasTable, classes: w.classes);
      }
    }

    final isFallback = snap.scheduleSource == 'fallback_static' ||
        snap.scheduleSource == 'fallback_env_json' ||
        snap.scheduleSource == 'env_json';

    if (!isFallback && snap.schedulesByWeek.isNotEmpty) {
      return (hasData: false, classes: const []);
    }

    // Match classes strictly to the specific date of each weekday in [mon, sun]
    final matched = <ScheduleClass>[];
    for (final cls in snap.weeklyClasses) {
      if (cls.day < 2 || cls.day > 8) continue;
      final dayIso = _fmtIso(mon.add(Duration(days: cls.day - 2)));
      final afterStart = cls.startDate.isEmpty || dayIso.compareTo(cls.startDate) >= 0;
      final beforeEnd = cls.endDate.isEmpty || dayIso.compareTo(cls.endDate) <= 0;
      if (afterStart && beforeEnd && dayIso.compareTo(monIso) >= 0 && dayIso.compareTo(sunIso) <= 0) {
        matched.add(cls);
      }
    }
    return (hasData: true, classes: matched);
  }

  Widget? _typeBadge(String type) {
    switch (type) {
      case 'exam':
        return _pill('Lịch thi', Colors.red);
      case 'makeup':
        return _pill('Học bù', Colors.orange);
      case 'online':
        return _pill('Trực tuyến', Colors.blue);
      default:
        return null;
    }
  }

  Widget _pill(String text, MaterialColor color) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(text, style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: color.shade700)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final snap = widget.snapshot;
    final hasWarning = snap.scheduleSource != 'dynamic_ok' || (snap.scheduleWarning ?? '').isNotEmpty;
    final mon = _selectedMonday;
    final sun = mon.add(const Duration(days: 6));
    final todayIso = _fmtIso(_todayDate);
    final resolved = _resolveWeek(mon, sun);

    final grouped = <int, List<ScheduleClass>>{};
    for (final cls in resolved.classes) {
      grouped.putIfAbsent(cls.day, () => []).add(cls);
    }
    final sortedDays = grouped.keys.toList()..sort();

    return RefreshIndicator(
      onRefresh: widget.onRefresh,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
        children: [
          if (hasWarning)
            Container(
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Colors.amber.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: Colors.amber.shade400),
              ),
              child: Text(
                '⚠️ ${snap.scheduleWarning ?? "Đang dùng lịch dự phòng (${snap.scheduleSource})."}',
                style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
              ),
            ),
          Card(
            elevation: 0,
            margin: const EdgeInsets.only(bottom: 8),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
              side: BorderSide(color: cs.outlineVariant),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
              child: Row(
                children: [
                  IconButton(
                    tooltip: 'Tuần trước',
                    onPressed: () => setState(() => _weekOffset -= 1),
                    icon: const Icon(Icons.chevron_left),
                  ),
                  Expanded(
                    child: Text(
                      _weekTitle(mon, sun),
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13),
                    ),
                  ),
                  if (_weekOffset != 0)
                    TextButton(
                      onPressed: () => setState(() => _weekOffset = 0),
                      child: const Text('Hôm nay', style: TextStyle(fontSize: 12)),
                    ),
                  IconButton(
                    tooltip: 'Tuần sau',
                    onPressed: () => setState(() => _weekOffset += 1),
                    icon: const Icon(Icons.chevron_right),
                  ),
                ],
              ),
            ),
          ),
          Text(
            'Khoảng đệm kiểm tra trùng lịch: ±${snap.bufferMinutes} phút',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(color: cs.onSurfaceVariant),
          ),
          const SizedBox(height: 8),
          if (!resolved.hasData)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 40),
              child: Center(
                child: Text(
                  'Chưa có dữ liệu đồng bộ cho tuần ${_fmtShort(mon)} - ${_fmtShort(sun)}.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: cs.onSurfaceVariant),
                ),
              ),
            )
          else if (sortedDays.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 40),
              child: Center(
                child: Text(
                  'Không có buổi học nào trong tuần ${_fmtShort(mon)} - ${_fmtShort(sun)}.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: cs.onSurfaceVariant),
                ),
              ),
            ),
          for (final day in sortedDays) ...[
            Builder(builder: (context) {
              final dayDate = mon.add(Duration(days: day - 2));
              final isToday = _fmtIso(dayDate) == todayIso;
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: Row(
                      children: [
                        Text(
                          '${_dayLabel(day)} • ${_fmtShort(dayDate)}',
                          style: Theme.of(context).textTheme.titleSmall?.copyWith(
                                fontWeight: FontWeight.bold,
                                color: isToday ? cs.primary : cs.onSurface,
                              ),
                        ),
                        if (isToday) ...[
                          const SizedBox(width: 8),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                            decoration: BoxDecoration(
                              color: cs.primaryContainer,
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(
                              'Hôm nay',
                              style: TextStyle(fontSize: 10, fontWeight: FontWeight.bold, color: cs.onPrimaryContainer),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  for (final cls in grouped[day]!)
                    Card(
                      margin: const EdgeInsets.only(bottom: 8),
                      elevation: 0,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(10),
                        side: BorderSide(color: isToday ? cs.primary.withValues(alpha: 0.6) : cs.outlineVariant),
                      ),
                      child: ListTile(
                        dense: true,
                        title: Row(
                          children: [
                            Expanded(child: Text(cls.subject, style: const TextStyle(fontWeight: FontWeight.w600))),
                            if (_typeBadge(cls.type) case final badge?) ...[
                              const SizedBox(width: 6),
                              badge,
                            ],
                          ],
                        ),
                        subtitle: Text(
                          '${cls.start} - ${cls.end} • Phòng ${cls.room}${cls.lecturer.isNotEmpty ? " • ${cls.lecturer}" : ""}',
                        ),
                      ),
                    ),
                ],
              );
            }),
          ],
        ],
      ),
    );
  }
}
