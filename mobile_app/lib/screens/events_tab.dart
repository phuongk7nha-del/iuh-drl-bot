// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../models/models.dart';

class EventsTab extends StatelessWidget {
  final BotSnapshot snapshot;
  final EventFilter filter;
  final ValueChanged<EventFilter> onFilterChange;
  final Map<String, String> localMarks;
  final Future<void> Function() onRefresh;
  final void Function(DrlEvent ev) onOpenDetail;
  final void Function(DrlEvent ev) onQuickRegister;

  const EventsTab({
    super.key,
    required this.snapshot,
    required this.filter,
    required this.onFilterChange,
    required this.localMarks,
    required this.onRefresh,
    required this.onOpenDetail,
    required this.onQuickRegister,
  });

  List<DrlEvent> get _filteredEvents {
    return snapshot.events.where((ev) {
      switch (filter) {
        case EventFilter.all:
          return true;
        case EventFilter.openFree:
          return ev.isAvailable && !ev.conflictInfo.isConflict;
        case EventFilter.openAll:
          return ev.isAvailable;
        case EventFilter.closed:
          return !ev.isAvailable;
      }
    }).toList();
  }

  bool get _isStaleDaytime {
    final updated = snapshot.updatedAt;
    if (updated == null) return true;
    final vnHour = updated.toUtc().add(const Duration(hours: 7)).hour;
    final isDay = vnHour >= 7 && vnHour < 22;
    return isDay && DateTime.now().difference(updated).inMinutes > 50;
  }

  String _relativeTime(DateTime? dt) {
    if (dt == null) return 'Chưa có dữ liệu';
    final diff = DateTime.now().difference(dt);
    if (diff.inMinutes < 1) return 'Vừa cập nhật';
    if (diff.inMinutes < 60) return 'Cập nhật ${diff.inMinutes} phút trước';
    return 'Cập nhật ${diff.inHours} giờ trước';
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final events = _filteredEvents;

    return RefreshIndicator(
      onRefresh: onRefresh,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
        children: [
          Row(
            children: [
              Icon(
                _isStaleDaytime ? Icons.warning_amber_rounded : Icons.check_circle_outline,
                size: 16,
                color: _isStaleDaytime ? Colors.orange : Colors.green,
              ),
              const SizedBox(width: 6),
              Text(
                _relativeTime(snapshot.updatedAt),
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: _isStaleDaytime ? Colors.orange.shade700 : null,
                      fontWeight: _isStaleDaytime ? FontWeight.w600 : null,
                    ),
              ),
            ],
          ),
          if (_isStaleDaytime) ...[
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Colors.orange.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: Colors.orange.shade300),
              ),
              child: const Text(
                '⚠️ Dữ liệu quét đã trễ hơn 50 phút vào ban ngày. Kéo xuống để làm mới hoặc kiểm tra GitHub Actions.',
                style: TextStyle(fontSize: 12),
              ),
            ),
          ],
          const SizedBox(height: 8),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _chip('Tất cả', EventFilter.all),
                const SizedBox(width: 6),
                _chip('Đang mở & Trống lịch', EventFilter.openFree),
                const SizedBox(width: 6),
                _chip('Đang mở (gồm trùng)', EventFilter.openAll),
                const SizedBox(width: 6),
                _chip('Đã đóng', EventFilter.closed),
              ],
            ),
          ),
          const SizedBox(height: 10),
          if (events.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 40),
              child: Center(
                child: Text(
                  'Không có sự kiện nào khớp bộ lọc.',
                  style: TextStyle(color: cs.onSurfaceVariant),
                ),
              ),
            ),
          for (final ev in events) _buildCard(context, ev),
        ],
      ),
    );
  }

  Widget _chip(String label, EventFilter value) {
    return ChoiceChip(
      label: Text(label, style: const TextStyle(fontSize: 12)),
      selected: filter == value,
      onSelected: (_) => onFilterChange(value),
    );
  }

  Widget _buildCard(BuildContext context, DrlEvent ev) {
    final cs = Theme.of(context).colorScheme;
    final mark = localMarks[ev.id];
    final slotText = ev.slots != null
        ? 'Còn ${ev.slots!.remaining}/${ev.slots!.total}'
        : ev.rawStatus;

    Color badgeBg;
    Color badgeFg;
    String badgeText;
    if (!ev.isAvailable) {
      badgeBg = Colors.grey.withValues(alpha: 0.16);
      badgeFg = Colors.grey.shade700;
      badgeText = ev.rawStatus.isNotEmpty ? ev.rawStatus : 'Đã đóng';
    } else if (ev.conflictInfo.isConflict) {
      badgeBg = Colors.red.withValues(alpha: 0.12);
      badgeFg = Colors.red.shade700;
      badgeText = ev.conflictInfo.label;
    } else {
      badgeBg = Colors.green.withValues(alpha: 0.12);
      badgeFg = Colors.green.shade700;
      badgeText = '✅ Trống lịch';
    }

    return Card(
      margin: const EdgeInsets.only(bottom: 10),
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: cs.outlineVariant),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () => onOpenDetail(ev),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    // Line 1: Title + Points
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            ev.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14),
                          ),
                        ),
                        if (ev.points.isNotEmpty) ...[
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                            decoration: BoxDecoration(
                              color: cs.primaryContainer,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              '+${ev.points}đ',
                              style: TextStyle(fontSize: 11, fontWeight: FontWeight.bold, color: cs.onPrimaryContainer),
                            ),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 4),
                    // Line 2: Time + Location + Slots
                    Text(
                      '${ev.timeText.isNotEmpty ? ev.timeText : "Chưa rõ giờ"} • ${ev.location.isNotEmpty ? ev.location : "N/A"} • $slotText',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                    ),
                    const SizedBox(height: 6),
                    // Line 3: Conflict badge + F2 mark
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                          decoration: BoxDecoration(color: badgeBg, borderRadius: BorderRadius.circular(6)),
                          child: Text(badgeText, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: badgeFg)),
                        ),
                        if (mark != null)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                            decoration: BoxDecoration(
                              color: cs.secondaryContainer,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              mark == 'registered' ? '✔ Đã tự ĐK' : '★ Quan tâm',
                              style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: cs.onSecondaryContainer),
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              FilledButton.tonal(
                onPressed: ev.isAvailable ? () => onQuickRegister(ev) : null,
                style: FilledButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  minimumSize: const Size(0, 36),
                ),
                child: Text(ev.isAvailable ? 'Đăng ký' : 'Đóng', style: const TextStyle(fontSize: 12)),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
