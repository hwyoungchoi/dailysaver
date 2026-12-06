# 하루저금 프로젝트 진행 현황

## 완료 단계

- **Phase 1 — 분석 및 설계**
- **Phase 2 — 개발 환경 및 React 기본 구조**
- **Phase 3 — 핵심 금융 로직 및 경계값 테스트**
- **Phase 4 — 실제 금융 데이터 기반 핵심 UI**
- **Phase 5 — 기간 통계, 저축 그래프, 마이너스 잔액 분석 및 CSV**
- **Phase 6 — 알림, 정산, 백업/복원 핵심 웹 기능 구현 (일부 정책/플랫폼 기능 미완료)**
- **Phase 7 — 백업 schema 버전 관리, 과거 백업 마이그레이션 및 위젯 디자인 설정 백업**
- **Phase 8 — 거래 기록 삭제 및 영구 삭제 수명주기 (웹 구현 완료, 플랫폼 제약 존재)**

## Phase 6 구현 내용

- 알림 설정(5개 유형, 기본 ON), IndexedDB 알림 이력, 개별 삭제/전체 확인 삭제, 화면 이동을 연결했습니다. 알림은 브라우저 내부 UI이며 OS 푸시 알림은 아닙니다.
- 예산 초과 최초 전환, 원장 기준 마이너스 발생/회복, 새 정산 완료 및 14일 수동 백업 권장 알림을 생성합니다. 상태가 지속되는 동안 반복 발생하지 않도록 이전/이후 상태를 비교합니다.
- 앱 시작, 브라우저 focus/visibility 복귀 및 30초 주기 점검에서 기존 Phase 3 정산 catch-up을 재사용합니다. KST 기준 오늘 이전 날짜를 순차 정산하며 날짜 고유 인덱스로 중복을 방지합니다.
- 자동 백업은 03:00 KST 경계 이후 점검 시 실행하고, gzip + AES-GCM(비추출 기기 로컬 키)으로 IndexedDB에 보관합니다. 보관 개수(10/30/50/100), 기간, 재시도 간격, 실패/오류 기록을 지원합니다. 기본 30개/30일, 최초 실행에 더해 최대 3회 재시도입니다.
- 수동 JSON 백업은 압축/비압축 및 암호화/일반 4개 조합을 지원합니다. 비밀번호 암호화는 PBKDF2-SHA-256(310,000회)와 AES-256-GCM이며, 비밀번호는 저장하지 않습니다. 파일 저장 선택기는 브라우저 API 지원 시 사용하고 아니면 다운로드합니다.
- 백업 미리보기는 SHA-256 무결성, 메타데이터, 데이터별 건수, 지출/저축 샘플을 표시합니다. 잘못된 암호, 손상 및 미지원 백업 포맷은 복원하지 않습니다.
- 덮어쓰기와 병합을 지원합니다. 복원/병합 전 현재 snapshot을 암호화 임시 저장하고, IndexedDB 단일 트랜잭션으로 교체합니다. UUID 중복, 유사 레코드, 동일 UUID 충돌 및 개별/일괄 충돌 선택을 지원합니다.
- 성공한 복원은 24시간 내 취소할 수 있습니다. 실패 시 기존 데이터가 transaction으로 보호되고 오류를 기록합니다. 앱 시작 시 중단 복원은 실패 처리하며, 24시간이 지난 임시 백업은 정리합니다.
- 작업 이력과 오류 상세, 필터, 개별/전체 삭제, UTF-8 BOM 작업 CSV를 추가했습니다. 저장소 용량 표시는 브라우저 origin 할당량으로만 표시합니다.

## Phase 6 한계 및 미완료 정책

- 브라우저가 종료된 동안 자정 정산이나 03:00 자동 백업이 실행되지 않습니다. 다시 실행했을 때 정산은 날짜별 catch-up을 하지만 자동 백업은 최신 누락 스케줄의 현재 snapshot 하나만 생성합니다. 과거 시점 백업을 되살리지는 않습니다.
- 자동 백업 키는 IndexedDB에 있는 비추출 Web Crypto 키이며 OS 보안 저장소가 아닙니다. 브라우저 데이터 삭제/프로필 변경/기기 이동 시 자동 백업을 해독하지 못할 수 있으므로 수동 백업을 별도 보관해야 합니다.
- Android SQLite, WorkManager, 네이티브 파일 선택기, OS 알림은 미구현이며 백그라운드 기능을 제공한다고 표시하지 않습니다.
- Phase 8은 지출 삭제 수명주기를 구현했습니다. 브라우저 종료 중 스케줄 실행 및 Android 네이티브 알림/저장소 연동은 지원하지 않습니다.
- 백업 컨테이너 포맷은 버전 1만 지원합니다. 데이터 schema 1·2 및 알려진 구조의 버전 정보 없는 Phase 6 백업은 Phase 7 마이그레이션으로 지원합니다. 복원 검증은 현재 구현된 snapshot 구조/UUID/금액/원장/정산·초과 참조를 확인하며, 구매·환불 연결 등 미구현 관계의 정합성 검증은 확장 필요합니다.
- 수동 저장은 브라우저에서 지원하는 파일 저장 선택기 또는 다운로드입니다. 저장 위치 기억 및 Android 공유/시스템 파일 선택은 미구현입니다.

## Phase 6 변경 파일

- 추가: `apps/web/src/domain/notifications.ts`, `notifications.test.ts`, `apps/web/src/storage/settlementScheduler.ts`, `settlementScheduler.test.ts`
- 추가: `apps/web/src/storage/backupArchive.ts`, `backupArchive.test.ts`, `backupManager.ts`, `backupManager.test.ts`
- 추가: `apps/web/src/storage/restoreManager.ts`, `restoreManager.test.ts`, `apps/web/src/screens/BackupScreen.tsx`
- 수정: `apps/web/src/domain/models.ts`, `apps/web/src/storage/indexedDbRepository.ts` (DB v4), `financeRepository.ts`, `apps/web/src/App.tsx`, `apps/web/src/index.css`
- 문서: `README.md`, `TECHNICAL_DESIGN.md`, `PROJECT_STATUS.md`

## Phase 6 검증 결과

- 전체 테스트: **15개 파일, 100개 테스트 통과**
- TypeScript 검사 (`npm --prefix apps/web run typecheck`): 통과
- 린트 (`npm --prefix apps/web run lint`): 통과
- 프로덕션 빌드 (`npm --prefix apps/web run build`): 통과
- `git diff --check`: 통과
- Phase 6 집중 테스트에는 알림 이벤트/설정, KST 정산 catch-up, 4가지 수동 백업 조합, 자동 백업 시각/기기 키 복호화/보관 기간·개수/재시도, 무결성 및 암호 오류, 덮어쓰기/병합/충돌, 삭제 ID 보존, 실패 롤백, 복원 취소/만료, 중단 복원 처리 등이 포함됩니다.
- 패키지 추가/설치: 없음. 기존 `apps/web/node_modules`를 사용했습니다.
- Python 3.11.13과 Streamlit 1.68.0 확인. Python 환경/패키지는 변경하지 않았습니다. Git commit/push도 하지 않았으며 세션 시작 전 존재하던 파일 변경/삭제 상태를 유지합니다.

## Phase 7 구현 내용

- 백업 컨테이너 버전(`formatVersion: 1`)과 데이터 구조 버전(`schemaVersion: 3`)을 분리했습니다. 현재 백업은 앱 버전, 생성 시각, `haru-savings.finance-snapshot` 식별자, 저장소 목록 manifest, 데이터/메타데이터 SHA-256을 기록합니다.
- 알려진 versionless Phase 6 백업은 `formatVersion: 1` 및 전체 필수 저장소 배열을 확인한 후 schema 1로 식별합니다. schema 1→2→3 및 명시 schema 2→3 순서로 변환합니다. 필수 금융 데이터와 선택 설정을 각각 검증하고 선택값 기본 적용 내역을 반환합니다.
- 변환은 원본을 변경하지 않는 임시 snapshot에서 수행합니다. 미래 schema, 지원하지 않는 데이터 저장소, 필수 컬렉션 누락, 무결성/금융 데이터 검증 실패 시 미리보기에서 복원을 중단합니다. 미리보기/마이그레이션 실패는 오류 이력에 기록합니다.
- 읽기 전용 미리보기에 백업 앱/포맷/schema 버전, 변환 단계, 가능 여부, 저장소별 변환 전후 건수, 선택 필드 기본값 및 무결성 결과를 표시합니다. 마이그레이션 완료 후에도 기존 덮어쓰기/병합 및 충돌 선택 흐름을 사용합니다.
- `AppSettings.widgetPreferences`에 테마, 투명도, 글자 크기, 작은/큰 레이아웃, 자동 새로고침과 간격, 수동 새로고침 설정을 저장하고 snapshot에 포함합니다. 과거 백업에서 필드가 빠졌으면 기본값을 적용해 보고합니다. 런처 배치/실제 위젯 크기와 실제 Android 위젯은 범위 밖입니다.

## Phase 7 변경 파일

- 추가: `apps/web/src/domain/widgetPreferences.ts`
- 추가: `apps/web/src/storage/backupMigrations.ts`, `apps/web/src/storage/backupMigrations.test.ts`
- 수정: `apps/web/src/domain/models.ts`, `apps/web/src/storage/backupArchive.ts`, `backupManager.ts`, `restoreManager.ts`, `apps/web/src/App.tsx`, `apps/web/src/screens/BackupScreen.tsx`, `apps/web/src/index.css`
- 문서 갱신: `README.md`, `TECHNICAL_DESIGN.md`, `PROJECT_STATUS.md`

## Phase 7 검증 결과

- 전체 테스트: **16개 테스트 파일, 113개 테스트 통과**
- TypeScript 검사 및 프로덕션 빌드 (`npm --prefix apps/web run build`): 통과 (`tsc -b` 포함)
- 린트 (`npm --prefix apps/web run lint`, Oxlint): 통과
- `git diff --check`: 통과
- 백업 생성/미리보기, 무결성 검사, 이전 버전 변환, 미래/손상/필수 필드 오류, 기본값 보고, 위젯 설정 복원, 덮어쓰기/병합 회귀 테스트 통과.
- 의존성 추가/설치: 없음. 기존 웹 앱 의존성과 체크섬 확인한 Node.js 임시 실행 파일을 사용했습니다. Python/Streamlit 환경은 변경하지 않았습니다.
- Git commit/push는 하지 않았습니다. 작업 전부터 존재하던 파일 수정·삭제 상태를 복구하거나 삭제하지 않았습니다.

## Phase 5 구현 내용

- 통계 화면을 실제 IndexedDB 데이터와 연결하고 일간/주간/월간/연간/사용자 지정 기간 선택을 추가했습니다. 주간은 월요일부터 일요일까지입니다.
- 총지출, 총저축, 전체 날짜 기준 평균 지출, 예산 내/초과/미설정일 및 기간 종료 잔액을 계산합니다. 이전 기간 자동 비교와 길이가 다른 두 기간의 직접 비교를 지원하고 이전 값이 0이면 변화율을 계산 불가로 표시합니다.
- 세 가지 실제 거래 그래프를 추가했습니다: 누적 잔액 추이, 일별 저축 흐름(하루 잔여 예산 저축/기타 입금/차감), 월별 입금 합계. 실제 값이 없으면 빈 상태를 표시하고 예시 숫자를 만들지 않습니다.
- 별도 마이너스 분석 영역에 현재 잔액/부족액, 전체 발생 횟수/일수/최장 연속 기간, 선택 기간 및 역대 최저 잔액, 원인별 차감 집계, 회복 기록을 추가했습니다.
- 장부 순서 기준으로 마이너스 진입과 회복을 판정합니다. 회복에 사용된 금액은 부족액을 상쇄한 실제 입금액으로 계산하고, 취소/정정 장부는 유효 거래 기준으로 재계산합니다.
- 마이너스 분석의 전체 또는 선택 기간, 선택 항목을 한글 UTF-8 BOM CSV로 내보냅니다. 알림 연동용 전이 이벤트 타입/발행 경계만 마련했으며 알림 발송은 구현하지 않았습니다.
- 저축 화면에서 마이너스 분석으로 이동할 수 있는 바로가기를 추가했습니다. 모바일 그래프와 표는 가로 스크롤 등 반응형 스타일을 사용합니다.

## Phase 5 변경 파일

- 추가: `apps/web/src/domain/finance/analytics.ts`, `analytics.test.ts`, `negativeCsv.ts`
- 추가: `apps/web/src/screens/StatisticsScreen.tsx`, `StatisticsScreen.test.tsx`
- 수정: `apps/web/src/domain/finance/index.ts`, `apps/web/src/App.tsx`, `apps/web/src/App.test.tsx`, `apps/web/src/screens/SavingsScreen.tsx`, `apps/web/src/index.css`
- 문서 갱신: `README.md`, `TECHNICAL_DESIGN.md`, `PROJECT_STATUS.md`

## Phase 5 검증 결과

- 전체 테스트: **10개 파일, 78개 테스트 통과**
- TypeScript 검사 (`npm --prefix apps/web run typecheck`): 통과
- 린트 (`npm --prefix apps/web run lint`): 통과
- 프로덕션 빌드 (`npm --prefix apps/web run build`): 통과
- 변경 공백 검사 (`git diff --check`): 통과
- Python `3.11.13`, Streamlit `1.68.0`: 확인. Python 환경이나 패키지는 변경하지 않았습니다.
- Phase 5 의존성 추가/설치: 없음. 기존 `apps/web/node_modules`를 사용했습니다.
- 테스트는 고정된 날짜와 금융 테스트 데이터로 수행했습니다. 실제 브라우저/기기별 시각 회귀 검증은 수행하지 않았습니다.

## Phase 4 구현 내용

- 5개 메뉴(홈, 지출 내역, 저축, 통계, 설정)와 PC 사이드바/모바일 하단 내비게이션을 구성했습니다.
- 예산 화면에 기본 예산, 요일별 예산, 특정 날짜 예산 편집 및 월간 달력을 구현했습니다. 우선순위는 특정 날짜 > 요일 > 기본 예산이며 오늘 변경은 다음 날부터 적용됩니다.
- 지출 등록/수정/소프트 삭제, 연속 입력, 미래 날짜 방지, 달력/목록, 검색·날짜/금액 필터와 정렬을 구현했습니다.
- 홈 화면에 오늘 예산과 잔여/초과, 사용률, 저축 잔액, 미정산 초과, 최근 지출을 연결했습니다. 예산 미설정일은 예산 상태를 분리해 표시합니다.
- 저축 화면에 직접 구매, 외부 결제 분담, 위시리스트 추가/수정/삭제/순서 변경/구매, 수동 입금·차감, 사유 관리, 장부 상세 및 마이너스 잔액을 연결했습니다.
- 미정산 초과 기록은 날짜별로 확인하고 사용자 확인 후에만 저축 잔액에서 차감합니다.
- 저장 중 중복 제출을 막고 해당 입력값을 잠급니다. 저장 실패 시 도메인 데이터를 업데이트하지 않고 오류를 표시합니다.
- 모든 화면은 IndexedDB를 사용하며 앱 재시작 후 저장 데이터를 다시 불러옵니다. 데이터 변경은 원자적 IndexedDB 트랜잭션으로 반영됩니다.
- 위시리스트의 마우스 드래그 정렬과 모바일/키보드 사용을 위한 위/아래 이동 버튼을 제공합니다.

## 예산 미설정일 정책 정정

예산이 없는 날짜에도 지출을 입력할 수 있습니다. 해당 날짜는 `unconfigured`로 구분하며 총지출은 집계하지만 일반 잔여 예산과 초과액을 계산하지 않습니다. 미정산 초과 기록이나 자동 저축도 만들지 않고, 통계에서 미설정 지출일/정산일을 따로 셉니다. 관련 Phase 3 로직과 테스트를 Phase 4 UI 작업 전에 수정했습니다.

## 주요 파일

- `apps/web/src/App.tsx`: 저장소 초기화, 메뉴/화면 전환, 원자적 변경과 과거 정산 변경 확인
- `apps/web/src/screens/BudgetScreen.tsx`: 예산 설정과 달력
- `apps/web/src/screens/ExpenseScreen.tsx`, `ExpenseEditor.tsx`: 지출 달력/목록, 검색/필터/정렬 및 입력
- `apps/web/src/screens/HomeScreen.tsx`: 오늘 요약과 모바일 지출 등록 동작
- `apps/web/src/screens/SavingsScreen.tsx`: 저축 거래, 구매, 위시리스트, 수동 조정 및 미정산 초과 처리
- `apps/web/src/domain/finance/`: 공통 금융 계산 및 mutations/savings 테스트
- `apps/web/src/storage/financeRepository.ts`, `indexedDbRepository.ts`: 상태 저장과 IndexedDB 버전 3
- `apps/web/src/index.css`, `components/MoneyField.tsx`, `lib/format.ts`: 반응형 스타일, 원화 입력과 표기
- `README.md`, `TECHNICAL_DESIGN.md`, `PROJECT_STATUS.md`: 현재 구현·검증 문서

## 검증

- 테스트: **8개 파일, 56개 테스트 통과**
- TypeScript: `npm --prefix apps/web run typecheck` 통과
- 린트: `npm --prefix apps/web run lint` 통과
- 프로덕션 빌드: `npm --prefix apps/web run build` 통과
- 앱 통합: IndexedDB에서 실제 데이터를 저장하고 앱 재마운트 후 복원, 예산/지출/저축/위시리스트 구매 및 모바일용 위시리스트 순서 버튼 확인
- 개발 서버: `npm --prefix apps/web run dev -- --host 0.0.0.0` 실행 후 `http://127.0.0.1:5173/` HTTP 응답 확인
- 패키지 추가/설치: 이번 Phase 4에서는 새 패키지를 추가하거나 설치하지 않았습니다. 기존 `apps/web/node_modules`를 사용했습니다.
- 검증용 Node.js 22.23.5는 체크섬 확인 후 `/tmp`의 임시 실행 파일로 사용했습니다. 지속적인 Codespaces Node 기능은 Dev Container 재빌드 후 적용됩니다.

## 환경 및 Git 상태

- Python 3.11.13과 Streamlit 1.68.0 런타임/패키지를 확인했습니다. Python 버전이나 Python 패키지를 변경하지 않았습니다.
- 기존 Streamlit 앱/`requirements.txt` 등 삭제 예정 파일은 사용자 작업 상태 그대로 유지했습니다. 삭제를 복구하거나 새로 삭제하지 않았습니다.
- `.devcontainer/devcontainer.json`은 Node 22 기능, 웹 앱 설치/실행과 Codespaces 포트 설정을 포함합니다. 기존 Python 환경 설정은 유지합니다.
- Git commit/push는 하지 않았습니다. 이전부터 존재하던 파일 삭제 및 미커밋 변경은 그대로 남아 있습니다.

## 미완료 범위 및 다음 단계

- JSON 백업/복원 및 데이터 병합
- Android Capacitor 연결, 실제 SQLite 구현, Kotlin 알림/위젯 및 APK
- 정산/거래 전체 감사 이력과 시스템 거래 취소·정정 관리 UI
- 브라우저/Android 백그라운드 자정 정산 스케줄러
- 알림 이벤트의 영속 저장 및 실제 플랫폼 알림 발송
- 실제 브라우저에서 모바일/태블릿/PC 폭을 직접 조작하는 시각 회귀 검증은 수행하지 않았습니다. CSS 반응형 규칙, React 통합 테스트, 개발 서버 응답까지 확인했습니다.

다음 단계에서는 JSON 백업/복원 및 데이터 병합을 구현하고, Android 저장소를 연결하기 전에 공통 저장소 계약의 마이그레이션/원자성 테스트를 유지합니다. 운영체제가 앱을 종료한 동안 정산이 실행된다고 보장하지 않으며, 앱 재실행 시 catch-up 정산을 호출하는 연결은 별도 작업입니다.

## Phase 8 구현 내용

- 지출 소프트 삭제 시 KST 기준 달력 1년 후의 영구 삭제 예정일과 삭제 주기 ID를 기록합니다. 윤년 2월 29일은 다음 해 2월 마지막 날로 계산합니다.
- 삭제 예정 30일 전·7일 전 인앱 알림을 생성하고, 결정적 ID를 사용해 중복 알림을 막습니다. 설정에서 유형을 끌 수 있으며 앱 시작, 포커스 복귀 및 주기적 점검에서 누락 알림과 삭제 작업을 확인합니다.
- 영구 삭제 취소는 예정 작업만 멈추고 soft-deleted 상태는 유지합니다. 일반 거래 복원은 별도 확인을 거쳐 기존 정산 재계산 로직에 연결됩니다. 삭제 관리 화면은 삭제 시각, 예정일, 남은 기간, 알림 상태 및 취소/복원 기능을 제공합니다.
- 기한이 지난 지출을 단일 IndexedDB 트랜잭션에서 영구 삭제합니다. UUID tombstone, 최소 금융 감사 자료와 완료 이벤트를 원본 상세 삭제와 함께 저장하며, 원장·정산 기록은 유지합니다. 취소/삭제 경쟁 및 중복 실행은 조건부 트랜잭션 작업으로 방지합니다.
- 백업 schema 4에 삭제 상태, 수명주기 이벤트, 감사 기록 및 영구 삭제 ID를 포함합니다. 덮어쓰기/병합에서 기존 tombstone과 병합 대상 tombstone을 보존하고, 일치 지출은 기본 제외합니다. 복원 선택 시 거래별 경고와 추가 확인을 요구하며 tombstone 자체는 제거하지 않습니다.

## Phase 8 변경 파일

- 추가: `apps/web/src/storage/deletionLifecycle.ts`, `apps/web/src/storage/deletionLifecycle.test.ts`, `apps/web/src/screens/DeletedExpensesScreen.tsx`
- 수정: `apps/web/src/domain/models.ts`, `apps/web/src/domain/finance/dates.ts`, `apps/web/src/domain/finance/mutations.ts`, `apps/web/src/domain/finance/index.ts`, `apps/web/src/storage/indexedDbRepository.ts`, `apps/web/src/domain/notifications.ts`
- 수정: `apps/web/src/storage/backupMigrations.ts`, `apps/web/src/storage/backupArchive.ts`, `apps/web/src/storage/restoreManager.ts`, `apps/web/src/screens/BackupScreen.tsx`, `apps/web/src/App.tsx`, `apps/web/src/index.css`
- 테스트 수정/추가: `dates.test.ts`, `mutations.test.ts`, `restoreManager.test.ts`, `backupMigrations.test.ts`, `backupArchive.test.ts`, `App.test.tsx` 및 삭제 수명주기 테스트
- 문서 수정: `README.md`, `TECHNICAL_DESIGN.md`, `PROJECT_STATUS.md`

## Phase 8 검증 결과 및 제한

- 전체 테스트: **18개 파일, 123개 테스트 통과**
- TypeScript 검사 (`npm --prefix apps/web run build`의 `tsc -b`): 통과
- 린트 (`npm --prefix apps/web run lint`, Oxlint): 통과
- 프로덕션 빌드 (`npm --prefix apps/web run build`): 통과
- `git diff --check`: 통과
- 삭제 날짜 계산, 알림 중복 방지/설정, 삭제 취소와 거래 복원 구분, 트랜잭션 기반 영구 삭제, tombstone 보호 및 백업 마이그레이션·복원 회귀 테스트를 실행했습니다.
- 실제 브라우저의 종료 상태에서는 알림이나 자동 삭제가 실행되지 않습니다. 웹 maintenance는 재실행/포커스/실행 중 주기 확인으로 catch-up 합니다. Android 네이티브 알림, SQLite, 백그라운드 scheduler 및 실제 기기 검증은 미구현입니다.
- 기존 Python/Streamlit 환경은 변경하지 않았습니다. Git commit/push는 하지 않았습니다.

다음 Phase에서는 Android 네이티브 SQLite·알림·백그라운드 작업 연동을 진행하고, 실제 기기에서 데이터 마이그레이션과 삭제 수명주기를 검증합니다. 환불 관리 및 구매·환불 연결의 추가 검증도 별도 작업으로 남아 있습니다.
