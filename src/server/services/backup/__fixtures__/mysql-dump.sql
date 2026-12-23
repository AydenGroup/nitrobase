-- MySQL dump 10.13
USE `shop`;
DROP TABLE IF EXISTS `orders`;
CREATE TABLE `orders` (
  `id` int NOT NULL,
  `note` text
) ENGINE=InnoDB;
/*!40000 ALTER TABLE `orders` DISABLE KEYS */;
INSERT INTO `orders` VALUES (1,'a),(b'),(2,'it\'s \\'),(3,'x\'),(y'),(4,NULL),(5,'(('),(6,'\\\\'),(7,'it''s'),(8,_binary 'ab\0c'),(9,0x28293B);
INSERT INTO `orders` VALUES (10,'tail\n),(\r\Z\"q\"');
/*!40000 ALTER TABLE `orders` ENABLE KEYS */;
CREATE TABLE `empty` (`id` int);
CREATE TABLE `we``ird (x)` (`a` int);
INSERT INTO `we``ird (x)` (`a`,`b``c`) VALUES (1),(2);
CREATE TABLE `bad` (`a` int);
INSERT INTO `bad` VALUES (1,'unterminated
INSERT INTO `bad` VALUES (POINT(1,2));
USE `other`;
CREATE TABLE `orders` (`id` int);
INSERT INTO `orders` VALUES (1);
