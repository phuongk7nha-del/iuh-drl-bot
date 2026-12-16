// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../models/models.dart';

class ScheduleTab extends StatelessWidget {
  final BotSnapshot snapshot;

  const ScheduleTab({super.key, required this.snapshot});

  String _dayLabel(int day) => day == 8 ? 'Chủ nhật' : 'Thứ $day';

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final hasWarning = snapshot.scheduleSource != 'dynamic_ok' || (snapshot.scheduleWarning ?? '').isNotEmpty;

    final grouped = <int, List<ScheduleClass>>{};
    for (final cls in snapshot.weeklyClasses) {
      grouped.putIfAbsent(cls.day, () => []).add(cls);
    }
    final sortedDays = grouped.keys.toList()..sort();

    return ListView(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
      children: [
        if (hasWarning)
          Container(
            margin: const EdgeInsets.only(bottom: 12),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: Colors.amber.withValues(alpha: 0.14),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: Colors.amber.shade400),
            ),
            child: Text(
              '⚠️ ${snapshot.scheduleWarning ?? "Đang dùng lịch dự phòng (${snapshot.scheduleSource})."}',
              style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
            ),
          ),
        Text(
          'Khoảng đệm kiểm tra trùng lịch: ±${snapshot.bufferMinutes} phút',
          style: Theme.of(context).textTheme.bodySmall?.copyWith(color: cs.onSurfaceVariant),
        ),
        const SizedBox(height: 8),
        if (sortedDays.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 40),
            child: Center(child: Text('Không có buổi học nào trong lịch đã đồng bộ.')),
          ),
        for (final day in sortedDays) ...[
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Text(
              _dayLabel(day),
              style: Theme.of(context).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.bold, color: cs.primary),
            ),
          ),
          for (final cls in grouped[day]!)
            Card(
              margin: const EdgeInsets.only(bottom: 8),
              elevation: 0,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
                side: BorderSide(color: cs.outlineVariant),
              ),
              child: ListTile(
                dense: true,
                title: Text(cls.subject, style: const TextStyle(fontWeight: FontWeight.w600)),
                subtitle: Text('${cls.start} - ${cls.end} • Phòng ${cls.room}${cls.lecturer.isNotEmpty ? " • ${cls.lecturer}" : ""}'),
              ),
            ),
        ],
      ],
    );
  }
}
