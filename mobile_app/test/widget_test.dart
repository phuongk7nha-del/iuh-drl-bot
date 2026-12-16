import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:iuh_drl_mobile/data/mock_data.dart';
import 'package:iuh_drl_mobile/main.dart';
import 'package:iuh_drl_mobile/services/app_service.dart';

void main() {
  testWidgets('App renders Login cleanly without Supabase config', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    final service = AppService();
    await service.initServerConfig();

    final snap = buildMockSnapshot();
    expect(snap.events.isNotEmpty, true);

    await tester.pumpWidget(IuhDrlApp(service: service));
    await tester.pump();
    expect(find.text('IUH ĐRL'), findsWidgets);
    expect(find.text('Đăng nhập'), findsOneWidget);
  });
}
